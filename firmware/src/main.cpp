#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiManager.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Adafruit_SHT31.h>
#include <TinyGPSPlus.h>
#include <SPI.h>
#include <SD.h>
#include <driver/i2s.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <HX711.h>

#if __has_include("secrets.h")
#include "secrets.h"
#define SMARTHIVE_HAS_PRIVATE_WIFI 1
#else
#define SMARTHIVE_HAS_PRIVATE_WIFI 0
#endif

static constexpr int PIN_SDA = 21;
static constexpr int PIN_SCL = 22;
static constexpr int PIN_GPS_RX = 16;
static constexpr int PIN_GPS_TX = 17;
static constexpr int PIN_SD_CS = 5;
static constexpr int PIN_LORA_RX = 27;
static constexpr int PIN_LORA_TX = 26;
static constexpr int PIN_LORA_RST = 25;
static constexpr int PIN_MIC_SCK = 32;
static constexpr int PIN_MIC_WS = 33;
static constexpr int PIN_MIC_SD = 34;
static constexpr int PIN_IR_A = 35;
static constexpr int PIN_IR_B = 36;
static constexpr int PIN_DS18B20 = 4;
static constexpr int PIN_SCALE_DOUT = 13;
static constexpr int PIN_SCALE_SCK = 14;

static constexpr uint32_t SEND_INTERVAL_MS = 300000;  // 5 минут
static constexpr uint32_t WIFI_RETRY_MS = 10000;
static constexpr i2s_port_t MIC_I2S_PORT = I2S_NUM_0;

const char *DEFAULT_API_URL = "https://smarthive-mvp.vercel.app/api/telemetry";

Adafruit_SHT31 sht31;
TinyGPSPlus gps;
HardwareSerial gpsSerial(2);
HardwareSerial loraSerial(1);
Preferences prefs;
OneWire oneWire(PIN_DS18B20);
DallasTemperature ds18b20(&oneWire);
HX711 scale;

bool shtOk = false;
bool sdOk = false;
bool loraOk = false;
bool micOk = false;
bool ds18b20Ok = false;
bool scaleOk = false;
bool scaleCalibrated = false;
float scaleCalibration = 0.0f;
long scaleTareOffset = 0;
String serialCommand;
unsigned long lastSend = 0;
unsigned long lastWifiRetry = 0;
bool pendingSend = false;
unsigned long lastPendingTry = 0;
bool wifiWasConnected = false;
char apiUrl[160] = "https://smarthive-mvp.vercel.app/api/telemetry";
char apiKey[80] = "";
char deviceId[40] = "smarthive-01";

uint32_t irBeamACount = 0;
uint32_t irBeamBCount = 0;
int irARaw = HIGH;
int irBRaw = HIGH;
int irAStable = HIGH;
int irBStable = HIGH;
uint32_t irAChangedMs = 0;
uint32_t irBChangedMs = 0;

void pollIrBeams() {
  const uint32_t now = millis();
  const int rawA = digitalRead(PIN_IR_A);
  const int rawB = digitalRead(PIN_IR_B);

  if (rawA != irARaw) {
    irARaw = rawA;
    irAChangedMs = now;
  } else if (rawA != irAStable && now - irAChangedMs >= 30) {
    irAStable = rawA;
    if (irAStable == LOW) irBeamACount++;
  }

  if (rawB != irBRaw) {
    irBRaw = rawB;
    irBChangedMs = now;
  } else if (rawB != irBStable && now - irBChangedMs >= 30) {
    irBStable = rawB;
    if (irBStable == LOW) irBeamBCount++;
  }
}

void handleScaleCommand(const String &command) {
  if (command == "SCALE?") {
    Serial.printf("HX711 ready=%d calibrated=%d tare=%ld factor=%.6f\n",
                  scale.wait_ready_timeout(150) ? 1 : 0, scaleCalibrated ? 1 : 0,
                  scaleTareOffset, scaleCalibration);
    return;
  }
  if (command == "TARE") {
    if (!scale.wait_ready_timeout(1000)) {
      Serial.println("HX711 not ready; tare cancelled");
      return;
    }
    scaleTareOffset = scale.read_average(10);
    prefs.putLong("scaleTare", scaleTareOffset);
    Serial.printf("Tare saved: %ld\n", scaleTareOffset);
    return;
  }
  if (command.startsWith("CAL ")) {
    const float knownKg = command.substring(4).toFloat();
    if (knownKg <= 0.0f || !scale.wait_ready_timeout(1000)) {
      Serial.println("Use CAL <known_weight_kg> while that weight is on the platform");
      return;
    }
    const long loadedRaw = scale.read_average(10);
    scaleCalibration = static_cast<float>(loadedRaw - scaleTareOffset) / knownKg;
    scaleCalibrated = fabs(scaleCalibration) > 0.000001f;
    if (scaleCalibrated) prefs.putFloat("scaleFactor", scaleCalibration);
    Serial.printf("Calibration saved: %.6f counts/kg\n", scaleCalibration);
  }
}

void pollSerialCommands() {
  while (Serial.available()) {
    const char c = static_cast<char>(Serial.read());
    if (c == '\n' || c == '\r') {
      serialCommand.trim();
      if (serialCommand.length()) handleScaleCommand(serialCommand);
      serialCommand = "";
    } else if (serialCommand.length() < 63) {
      serialCommand += c;
    }
  }
}

String jsonEscape(const String &value) {
  String out;
  out.reserve(value.length() + 8);
  for (char c : value) {
    if (c == '\\' || c == '"') out += '\\';
    out += c;
  }
  return out;
}

bool setupMicrophone() {
  const i2s_config_t config = {
      .mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX),
      .sample_rate = 16000,
      .bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT,
      .channel_format = I2S_CHANNEL_FMT_ONLY_LEFT,
      .communication_format = I2S_COMM_FORMAT_I2S,
      .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
      .dma_buf_count = 4,
      .dma_buf_len = 256,
      .use_apll = false,
      .tx_desc_auto_clear = false,
      .fixed_mclk = 0,
  };
  const i2s_pin_config_t pins = {
      .bck_io_num = PIN_MIC_SCK,
      .ws_io_num = PIN_MIC_WS,
      .data_out_num = I2S_PIN_NO_CHANGE,
      .data_in_num = PIN_MIC_SD,
  };
  if (i2s_driver_install(MIC_I2S_PORT, &config, 0, nullptr) != ESP_OK) return false;
  if (i2s_set_pin(MIC_I2S_PORT, &pins) != ESP_OK) {
    i2s_driver_uninstall(MIC_I2S_PORT);
    return false;
  }
  i2s_zero_dma_buffer(MIC_I2S_PORT);
  return true;
}

float readSoundDbfs() {
  if (!micOk) return NAN;
  int32_t samples[256];
  size_t bytesRead = 0;
  if (i2s_read(MIC_I2S_PORT, samples, sizeof(samples), &bytesRead, pdMS_TO_TICKS(250)) != ESP_OK || bytesRead == 0) return NAN;
  const size_t count = bytesRead / sizeof(samples[0]);
  double sumSquares = 0.0;
  for (size_t i = 0; i < count; i++) {
    const double normalized = static_cast<double>(samples[i]) / 2147483648.0;
    sumSquares += normalized * normalized;
  }
  const double rms = sqrt(sumSquares / count);
  if (rms < 0.000001) return -90.0f;
  return constrain(static_cast<float>(20.0 * log10(rms)), -90.0f, 0.0f);
}

bool testLoRa() {
  while (loraSerial.available()) loraSerial.read();
  loraSerial.print("AT\r\n");
  const unsigned long start = millis();
  String response;
  while (millis() - start < 800) {
    while (loraSerial.available()) response += char(loraSerial.read());
    if (response.indexOf("+OK") >= 0 || response.indexOf("OK") >= 0) return true;
    delay(5);
  }
  return false;
}

void appendCsv(float temperature, float probeTemperature, float humidity, double lat, double lng,
               bool gpsValid, int satellites, float soundDbfs, uint32_t beamA,
               uint32_t beamB, long scaleRaw, float weightKg) {
  if (!sdOk) return;
  File f = SD.open("/telemetry.csv", FILE_APPEND);
  if (!f) return;
  if (f.size() == 0) {
    f.println("uptime_ms,temperature_c,probe_temperature_c,humidity_pct,latitude,longitude,gps_valid,satellites,wifi_rssi,lora_ok,mic_ok,sound_dbfs,ir_a_count,ir_b_count,scale_ok,scale_raw,weight_kg");
  }
  f.printf("%lu,%.2f,%.2f,%.2f,%.6f,%.6f,%d,%d,%d,%d,%d,%.2f,%lu,%lu,%d,%ld,%.3f\n",
           millis(), temperature, probeTemperature, humidity, lat, lng, gpsValid ? 1 : 0, satellites,
           WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : -127, loraOk ? 1 : 0,
           micOk ? 1 : 0, soundDbfs, static_cast<unsigned long>(beamA),
           static_cast<unsigned long>(beamB), scaleOk ? 1 : 0, scaleRaw, weightKg);
  f.close();
}

String buildPayload() {
  const float temperature = shtOk ? sht31.readTemperature() : NAN;
  const float humidity = shtOk ? sht31.readHumidity() : NAN;
  float probeTemperature = NAN;
  if (ds18b20Ok) {
    ds18b20.requestTemperatures();
    const float value = ds18b20.getTempCByIndex(0);
    if (value > -126.0f && value < 125.0f) probeTemperature = value;
  }
  const bool gpsValid = gps.location.isValid() && gps.location.age() < 10000;
  const double lat = gpsValid ? gps.location.lat() : 0.0;
  const double lng = gpsValid ? gps.location.lng() : 0.0;
  const int satellites = gps.satellites.isValid() ? gps.satellites.value() : 0;
  const float soundDbfs = readSoundDbfs();
  const uint32_t beamA = irBeamACount;
  const uint32_t beamB = irBeamBCount;
  long scaleRaw = 0;
  float weightKg = NAN;
  scaleOk = scale.wait_ready_timeout(150);
  if (scaleOk) {
    scaleRaw = scale.read_average(3);
    if (scaleCalibrated && fabs(scaleCalibration) > 0.000001f) {
      weightKg = static_cast<float>(scaleRaw - scaleTareOffset) / scaleCalibration;
    }
  }

  appendCsv(temperature, probeTemperature, humidity, lat, lng, gpsValid, satellites,
            soundDbfs, beamA, beamB, scaleRaw, weightKg);

  String payload = "{";
  payload += "\"deviceId\":\"" + jsonEscape(deviceId) + "\",";
  payload += "\"uptimeMs\":" + String(millis()) + ",";
  payload += "\"temperatureC\":" + (isnan(temperature) ? String("null") : String(temperature, 2)) + ",";
  payload += "\"humidityPct\":" + (isnan(humidity) ? String("null") : String(humidity, 2)) + ",";
  payload += "\"probeTemperatureC\":" + (isnan(probeTemperature) ? String("null") : String(probeTemperature, 2)) + ",";
  payload += "\"latitude\":" + (gpsValid ? String(lat, 6) : String("null")) + ",";
  payload += "\"longitude\":" + (gpsValid ? String(lng, 6) : String("null")) + ",";
  payload += "\"gpsValid\":" + String(gpsValid ? "true" : "false") + ",";
  payload += "\"satellites\":" + String(satellites) + ",";
  payload += "\"wifiRssi\":" + String(WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : -127) + ",";
  payload += "\"sht31Ok\":" + String(shtOk ? "true" : "false") + ",";
  payload += "\"microSdOk\":" + String(sdOk ? "true" : "false") + ",";
  payload += "\"loraOk\":" + String(loraOk ? "true" : "false") + ",";
  payload += "\"microphoneOk\":" + String(micOk ? "true" : "false") + ",";
  payload += "\"soundLevelDbfs\":" + (isnan(soundDbfs) ? String("null") : String(soundDbfs, 1)) + ",";
  payload += "\"irBeamACount\":" + String(beamA) + ",";
  payload += "\"irBeamBCount\":" + String(beamB) + ",";
  payload += "\"irBeamAActive\":" + String(digitalRead(PIN_IR_A) == LOW ? "true" : "false") + ",";
  payload += "\"irBeamBActive\":" + String(digitalRead(PIN_IR_B) == LOW ? "true" : "false") + ",";
  payload += "\"ds18b20Ok\":" + String(ds18b20Ok ? "true" : "false") + ",";
  payload += "\"scaleOk\":" + String(scaleOk ? "true" : "false") + ",";
  payload += "\"scaleCalibrated\":" + String(scaleCalibrated ? "true" : "false") + ",";
  payload += "\"scaleRaw\":" + (scaleOk ? String(scaleRaw) : String("null")) + ",";
  payload += "\"weightKg\":" + (isnan(weightKg) ? String("null") : String(weightKg, 3)) + ",";
  payload += "\"firmware\":\"0.4.4-factory\"";
  payload += "}";
  return payload;
}

// Returns true when the server answered. A report that could not be delivered is
// re-sent as soon as Wi-Fi comes back (see pendingSend in loop()).
bool sendTelemetry() {
  loraOk = testLoRa();
  const String payload = buildPayload();
  Serial.println(payload);
  if (strlen(apiUrl) == 0) return true;
  if (WiFi.status() != WL_CONNECTED) return false;
  // Reports go out only every 5 minutes, so retry a failed connection a few times
  // instead of losing the whole report (the first TLS connect right after Wi-Fi comes up often fails).
  for (int attempt = 1; attempt <= 3; attempt++) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.setConnectTimeout(8000);
    http.setTimeout(10000);
    if (!http.begin(client, apiUrl)) return true;
    http.addHeader("Content-Type", "application/json");
    if (strlen(apiKey)) http.addHeader("x-api-key", apiKey);
    const int code = http.POST(payload);
    http.end();
    Serial.printf("Telemetry HTTP status: %d (attempt %d)\n", code, attempt);
    if (code > 0) return true;  // the server answered; a 4xx will not fix itself by retrying
    delay(3000);
  }
  return false;
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
#if SMARTHIVE_HAS_PRIVATE_WIFI
  WiFi.begin(SMARTHIVE_WIFI_SSID, SMARTHIVE_WIFI_PASSWORD);
  const unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 15000) delay(250);
#else
  prefs.begin("smarthive", false);
  String storedUrl = prefs.getString("apiUrl", DEFAULT_API_URL);
  String storedKey = prefs.getString("apiKey", "");
  String storedDevice = prefs.getString("deviceId", "smarthive-01");
  storedUrl.toCharArray(apiUrl, sizeof(apiUrl));
  storedKey.toCharArray(apiKey, sizeof(apiKey));
  storedDevice.toCharArray(deviceId, sizeof(deviceId));
  WiFiManager wm;
  WiFiManagerParameter pUrl("api", "Vercel API URL", apiUrl, sizeof(apiUrl));
  WiFiManagerParameter pKey("key", "Device API key", apiKey, sizeof(apiKey));
  WiFiManagerParameter pDevice("device", "Device ID", deviceId, sizeof(deviceId));
  wm.addParameter(&pUrl);
  wm.addParameter(&pKey);
  wm.addParameter(&pDevice);
  wm.setConfigPortalTimeout(240);
  wm.setConnectTimeout(20);
  wm.setConnectRetries(3);

  // Setup portal only when no Wi-Fi is saved, or when BOOT is pressed during the first 3 s
  // after power-on (holding BOOT *while* pressing EN would enter the flashing mode instead).
  // Otherwise a short Wi-Fi hiccup at boot would leave the hive offline for 4 minutes.
  pinMode(0, INPUT_PULLUP);
  bool forcePortal = false;
  if (wm.getWiFiIsSaved()) {
    Serial.println("Press BOOT within 3 s to open the SmartHive-Setup Wi-Fi portal");
    const unsigned long waitStart = millis();
    while (millis() - waitStart < 3000) {
      if (digitalRead(0) == LOW) { forcePortal = true; break; }
      delay(20);
    }
    if (!forcePortal) wm.setEnableConfigPortal(false);
  }
  if (forcePortal) Serial.println("BOOT pressed: opening setup portal");

  const bool connected = forcePortal ? wm.startConfigPortal("SmartHive-Setup")
                                     : wm.autoConnect("SmartHive-Setup");
  if (connected) {
    strlcpy(apiUrl, pUrl.getValue(), sizeof(apiUrl));
    strlcpy(apiKey, pKey.getValue(), sizeof(apiKey));
    strlcpy(deviceId, pDevice.getValue(), sizeof(deviceId));
    prefs.putString("apiUrl", apiUrl);
    prefs.putString("apiKey", apiKey);
    prefs.putString("deviceId", deviceId);
  }
#endif
  Serial.printf("Wi-Fi: %s\n", WiFi.status() == WL_CONNECTED ? "connected" : "offline");
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("SmartHive firmware 0.4.4-factory booting");
  Wire.begin(PIN_SDA, PIN_SCL);
  shtOk = sht31.begin(0x44);
  Serial.printf("SHT3x: %s\n", shtOk ? "OK" : "not found");
  ds18b20.begin();
  ds18b20.setWaitForConversion(true);
  ds18b20Ok = ds18b20.getDeviceCount() > 0;
  Serial.printf("DS18B20: %s\n", ds18b20Ok ? "OK" : "not found");
  scale.begin(PIN_SCALE_DOUT, PIN_SCALE_SCK);
  prefs.begin("smarthive", false);
  scaleCalibration = prefs.getFloat("scaleFactor", 0.0f);
  scaleTareOffset = prefs.getLong("scaleTare", 0);
  scaleCalibrated = fabs(scaleCalibration) > 0.000001f;
  scaleOk = scale.wait_ready_timeout(150);
  Serial.printf("HX711: %s (%s)\n", scaleOk ? "OK" : "not found",
                scaleCalibrated ? "calibrated" : "not calibrated");
  Serial.println("Scale commands: SCALE?, TARE, CAL <known_weight_kg>");
  gpsSerial.begin(9600, SERIAL_8N1, PIN_GPS_RX, PIN_GPS_TX);
  Serial.println("GPS UART: ready");
  pinMode(PIN_LORA_RST, OUTPUT);
  digitalWrite(PIN_LORA_RST, HIGH);
  loraSerial.begin(115200, SERIAL_8N1, PIN_LORA_RX, PIN_LORA_TX);
  Serial.println("LoRa UART: ready");
  SPI.begin(18, 19, 23, PIN_SD_CS);
  sdOk = SD.begin(PIN_SD_CS, SPI);
  Serial.printf("microSD: %s\n", sdOk ? "OK" : "not found");
  micOk = setupMicrophone();
  Serial.printf("Microphone: %s\n", micOk ? "OK" : "not found");
  pinMode(PIN_IR_A, INPUT);
  pinMode(PIN_IR_B, INPUT);
  irARaw = irAStable = digitalRead(PIN_IR_A);
  irBRaw = irBStable = digitalRead(PIN_IR_B);
  connectWifi();
  pendingSend = !sendTelemetry();
  lastSend = millis();
  wifiWasConnected = WiFi.status() == WL_CONNECTED;
}

void loop() {
  while (gpsSerial.available()) gps.encode(gpsSerial.read());
  pollSerialCommands();
  pollIrBeams();

  const bool wifiNow = WiFi.status() == WL_CONNECTED;
  if (wifiNow != wifiWasConnected) {
    wifiWasConnected = wifiNow;
    Serial.printf("Wi-Fi: %s\n", wifiNow ? "connected" : "lost");
  }
  if (!wifiNow && millis() - lastWifiRetry >= WIFI_RETRY_MS) {
    lastWifiRetry = millis();
    WiFi.disconnect();
    WiFi.begin();  // saved network
  }

  if (millis() - lastSend >= SEND_INTERVAL_MS) {
    lastSend = millis();
    pendingSend = !sendTelemetry();
  } else if (pendingSend && wifiNow && millis() - lastPendingTry >= 30000) {
    lastPendingTry = millis();
    Serial.println("Wi-Fi is back: sending the missed report");
    pendingSend = !sendTelemetry();
  }
  delay(2);
}
