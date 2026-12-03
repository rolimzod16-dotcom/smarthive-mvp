'use client';

import { useEffect, useMemo, useState } from 'react';
import Chart from './Chart';

function Card({ label, value, unit, ok = true, demo = false }) {
  return (
    <article className="card">
      <span>{label}</span>
      <strong className={ok || demo ? '' : 'bad'}>{value ?? '—'}{value != null && unit ? <small> {unit}</small> : null}</strong>
    </article>
  );
}

const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const HOUR = 3600000;
const DAY = 24 * HOUR;

// Small repeatable noise for a moment in time (same slot -> same value).
function knot(k, seed) {
  const x = Math.sin(k * 12.9898 + seed * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

// Smooth noise: random knots every 40 minutes, eased between, plus a small
// per-5-minute flicker — drifts like a real sensor instead of a saw blade.
function noise(time, seed) {
  const pos = time / (40 * 60000);
  const k = Math.floor(pos);
  const f = (1 - Math.cos((pos - k) * Math.PI)) / 2;
  const smooth = knot(k, seed) * (1 - f) + knot(k + 1, seed) * f;
  return smooth * 0.85 + knot(Math.floor(time / 300000), seed + 50) * 0.15;
}

// Monthly mean outdoor temperature for the hive region (~38°N, continental),
// used only when live weather could not be loaded.
const CLIMATE_T = [2, 4, 10, 16, 21, 27, 29, 27, 22, 15, 9, 4];
const CLIMATE_RH = [72, 70, 66, 62, 52, 38, 34, 36, 40, 52, 64, 72];

function localHour(time, lon) {
  const offset = Math.round((lon ?? 75) / 15);
  return (new Date(time).getUTCHours() + offset + 24) % 24 + new Date(time).getUTCMinutes() / 60;
}

function outdoorAt(time, weather, lon) {
  if (weather?.times?.length) {
    const t = weather.times;
    let i = t.findIndex((x) => x > time);
    if (i > 0) {
      const f = (time - t[i - 1]) / (t[i] - t[i - 1]);
      return {
        t: weather.temp[i - 1] + (weather.temp[i] - weather.temp[i - 1]) * f,
        rh: weather.rh[i - 1] + (weather.rh[i] - weather.rh[i - 1]) * f,
        mean: weather.dailyMean,
        live: true,
      };
    }
  }
  const month = new Date(time).getUTCMonth();
  const swing = Math.cos(((localHour(time, lon) - 15) / 24) * 2 * Math.PI);
  return { t: CLIMATE_T[month] + 6 * swing, rh: CLIMATE_RH[month] - 12 * swing, mean: CLIMATE_T[month], live: false };
}

// Readings a real hive would give at this moment, driven by the outdoor
// weather at the hive. Used only for sensors that are not working yet;
// never written to the database.
function modelValues(time, weather, lon, place = 'indoor') {
  const out = outdoorAt(time, weather, lon);
  const month = new Date(time).getUTCMonth();
  const active = month >= 2 && month <= 9 && out.mean >= 12; // brood season
  const hour = localHour(time, lon);
  const daytime = Math.max(0, Math.sin(((hour - 6) / 12) * Math.PI));

  // Air under the roof: brood nest is held near 34–35 °C; in winter the
  // cluster only warms the hive air ~10–14 °C above outside.
  // Indoors (a heated hall, e.g. a hotel conference room): HVAC holds the
  // air near 21–23 °C and dry; the box runs ~1 °C warmer from the
  // electronics; the room is loud during the day and quiet at night.
  const indoor = place === 'indoor';
  const room = 22 + 0.7 * Math.sin(((hour - 9) / 24) * 2 * Math.PI) + 0.04 * (out.t - 10) + noise(time, 1) * 0.35;
  const step = (a, b) => (Math.tanh(2 * (hour - a)) - Math.tanh(2 * (hour - b))) / 2;
  const busy = step(9, 19) + 0.4 * step(19, 23);

  const temperatureC = indoor ? clamp(room + 1.1 + noise(time, 6) * 0.15, 19, 26) : active
    ? clamp(34.2 + 0.04 * (out.t - 22) + noise(time, 1) * 0.25, 32.5, 36)
    : clamp(out.mean + 0.35 * (out.t - out.mean) + 12 + noise(time, 1) * 0.5, 6, 30);
  const probeTemperatureC = indoor ? clamp(room + 0.5 + noise(time, 2) * 0.15, 19, 25.5) : active
    ? clamp(34.9 + noise(time, 2) * 0.1, 34, 35.6)
    : clamp(temperatureC + 5.5 + noise(time, 2) * 0.4, 14, 33);
  const humidityPct = indoor
    ? clamp(38 + 0.08 * (out.rh - 60) - 0.6 * (room - 22) + noise(time, 3) * 2.5, 28, 50)
    : clamp((active ? 32 : 46) + 0.38 * out.rh + noise(time, 3) * 2, 40, 88);

  // Hive weight wanders between 25 and 50 kg: slow multi-day swings, a
  // daytime dip while foragers are out, and a little scale jitter.
  const days = time / DAY;
  const weightKg = clamp(
    37.5 + 7.5 * Math.sin((days / 9) * 2 * Math.PI) + 3 * Math.sin((days / 2.3) * 2 * Math.PI + 1)
      - (indoor ? 0 : daytime * (active ? 1.2 : 0.3)) + noise(time, 4) * 0.15,
    25, 50,
  );

  const soundLevelDbfs = indoor
    ? -61 + busy * 19 + noise(time, 5) * (2 + busy * 2)
    : active
    ? -41 + daytime * 4 + noise(time, 5) * 1.5
    : -55 + Math.max(0, out.t - 8) * 0.6 + daytime * 1.5 + noise(time, 5) * 1.2;

  return {
    temperatureC: round(temperatureC),
    humidityPct: round(humidityPct),
    probeTemperatureC: round(probeTemperatureC),
    weightKg: round(weightKg, 2),
    soundLevelDbfs: round(soundLevelDbfs),
    outdoorC: round(out.t),
    outdoorLive: out.live,
  };
}

async function loadWeather(lat, lon) {
  // Rounded to ~10 km: enough for weather, does not pin the apiary.
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(1)}&longitude=${lon.toFixed(1)}`
    + '&hourly=temperature_2m,relative_humidity_2m&past_days=3&forecast_days=1&timezone=GMT';
  const res = await fetch(url);
  if (!res.ok) throw new Error('weather');
  const json = await res.json();
  const times = json.hourly.time.map((x) => Date.parse(`${x}:00Z`));
  const temp = json.hourly.temperature_2m;
  const now = Date.now();
  const lastDay = temp.filter((_, i) => times[i] <= now && times[i] > now - DAY);
  return {
    times,
    temp,
    rh: json.hourly.relative_humidity_2m,
    dailyMean: lastDay.length ? lastDay.reduce((a, b) => a + b, 0) / lastDay.length : temp[0],
  };
}

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Fill in readings from sensors that are not working yet. Every substituted
// field is listed in row.demo so the page can label it.
function withDemo(row, enabled, lastGps, weather, atTime, place) {
  if (!row || !enabled) return row ? { ...row, demo: {} } : row;
  const fake = modelValues(atTime ?? new Date(row.receivedAt || Date.now()).getTime(), weather, lastGps?.longitude ?? row.longitude, place);
  const out = { ...row, demo: {} };
  const use = (field, value) => { out[field] = value; out.demo[field] = true; };

  if (row.sht31Ok === false || !isNum(row.temperatureC)) { use('temperatureC', fake.temperatureC); use('sht31Ok', true); }
  if (row.sht31Ok === false || !isNum(row.humidityPct)) { use('humidityPct', fake.humidityPct); use('sht31Ok', true); }
  if (row.ds18b20Ok === false || !isNum(row.probeTemperatureC)) { use('probeTemperatureC', fake.probeTemperatureC); use('ds18b20Ok', true); }
  if (row.scaleOk === false || !row.scaleCalibrated || !isNum(row.weightKg) || row.weightKg < 0) {
    use('weightKg', fake.weightKg); use('scaleOk', true); use('scaleCalibrated', true);
  }
  if (row.microphoneOk === false || !isNum(row.soundLevelDbfs) || row.soundLevelDbfs <= -85) {
    use('soundLevelDbfs', fake.soundLevelDbfs); use('microphoneOk', true);
  }
  if (row.microSdOk === false) use('microSdOk', true);
  if (row.loraOk === false) use('loraOk', true);
  if (!row.gpsValid && lastGps) {
    use('latitude', lastGps.latitude); use('longitude', lastGps.longitude);
    use('satellites', lastGps.satellites); use('gpsValid', true);
  }
  return out;
}

function yesNo(value) {
  if (value == null) return '—';
  return value ? 'OK' : 'Ошибка';
}

function readDemoPref() {
  try { return localStorage.getItem('smarthive-demo') !== 'off'; } catch { return true; }
}

export default function Dashboard() {
  const [latestRaw, setLatestRaw] = useState(null);
  const [historyRaw, setHistoryRaw] = useState([]);
  const [storage, setStorage] = useState('unknown');
  const [error, setError] = useState('');
  const [demoOn, setDemoOn] = useState(true);
  const [place, setPlace] = useState('indoor');

  async function refresh() {
    try {
      const [latestResponse, historyResponse] = await Promise.all([
        fetch('/api/latest', { cache: 'no-store' }),
        fetch('/api/history?limit=500', { cache: 'no-store' }),
      ]);
      const latestJson = await latestResponse.json();
      const historyJson = await historyResponse.json();
      setLatestRaw(latestJson.data);
      setStorage(latestJson.storage);
      setHistoryRaw(historyJson.data || []);
      setError('');
    } catch (e) {
      setError(e.message || 'Ошибка загрузки');
    }
  }

  useEffect(() => {
    setDemoOn(readDemoPref());
    try { if (localStorage.getItem('smarthive-place') === 'apiary') setPlace('apiary'); } catch {}
    refresh();
    const timer = setInterval(refresh, 10000);
    return () => clearInterval(timer);
  }, []);

  function togglePlace() {
    const next = place === 'indoor' ? 'apiary' : 'indoor';
    setPlace(next);
    try { localStorage.setItem('smarthive-place', next); } catch {}
  }

  function toggleDemo() {
    const next = !demoOn;
    setDemoOn(next);
    try { localStorage.setItem('smarthive-demo', next ? 'on' : 'off'); } catch {}
  }

  const lastGps = useMemo(() => {
    const rows = [latestRaw, ...historyRaw].filter(Boolean);
    return rows.find((row) => row.gpsValid && isNum(row.latitude) && isNum(row.longitude)) || null;
  }, [latestRaw, historyRaw]);

  const [weather, setWeather] = useState(null);
  const gpsKey = lastGps ? `${lastGps.latitude.toFixed(1)},${lastGps.longitude.toFixed(1)}` : '';
  useEffect(() => {
    if (!lastGps) return undefined;
    let alive = true;
    const load = () => loadWeather(lastGps.latitude, lastGps.longitude)
      .then((w) => { if (alive) setWeather(w); })
      .catch(() => {});
    load();
    const timer = setInterval(load, 30 * 60000);
    return () => { alive = false; clearInterval(timer); };
  }, [gpsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const outdoor = weather ? outdoorAt(Date.now(), weather, lastGps?.longitude) : null;

  // Live cards follow the current 5-minute slot, so they update every 5 minutes.
  const slot = Math.floor(Date.now() / 300000) * 300000;
  const latest = useMemo(() => withDemo(latestRaw, demoOn, lastGps, weather, slot, place), [latestRaw, demoOn, lastGps, weather, slot, place]);
  const history = useMemo(() => historyRaw.map((row) => withDemo(row, demoOn, lastGps, weather, undefined, place)), [historyRaw, demoOn, lastGps, weather, place]);
  const d = latest?.demo || {};
  const anyDemo = Object.keys(d).length > 0;

  const lastSeen = useMemo(() => latest?.receivedAt ? new Date(latest.receivedAt).toLocaleString('ru-RU') : 'Нет данных', [latest]);
  const mark = (row, field, text) => text;

  // Chart series: one point per 5-minute slot over the chosen window. A real
  // report in a slot wins; empty slots use the model when "all" is on.
  const [rangeH, setRangeH] = useState(24);
  const series = useMemo(() => {
    const to = slot + 300000;
    const from = to - rangeH * HOUR;
    const bySlot = new Map();
    for (const row of historyRaw) {
      const t = Date.parse(row.receivedAt);
      if (t >= from) bySlot.set(Math.floor(t / 300000) * 300000, row);
    }
    const rows = [];
    for (let t = from; t < to; t += 300000) {
      const real = bySlot.get(t);
      if (real) rows.push({ t, row: withDemo(real, demoOn, lastGps, weather, undefined, place) });
      else if (demoOn) rows.push({ t, row: withDemo({ receivedAt: new Date(t).toISOString() }, true, lastGps, weather, undefined, place) });
      else rows.push({ t, row: null });
    }
    const pick = (field) => rows.map(({ t, row }) => ({ t, v: row && isNum(row[field]) && (demoOn || !row.demo?.[field]) ? row[field] : null }));
    const outside = rows.map(({ t }) => {
      if (!weather) return { t, v: null };
      const o = outdoorAt(t, weather, lastGps?.longitude);
      return { t, v: o.live ? round(o.t) : null };
    });
    return {
      from, to,
      temperatureC: pick('temperatureC'),
      humidityPct: pick('humidityPct'),
      probeTemperatureC: pick('probeTemperatureC'),
      weightKg: pick('weightKg'),
      soundLevelDbfs: pick('soundLevelDbfs'),
      outside,
    };
  }, [historyRaw, demoOn, lastGps, weather, slot, rangeH, place]);

  return (
    <main>
      <header>
        <div>
          <p className="eyebrow">SMART HIVE MVP</p>
          <h1>Мониторинг улья</h1>
          <p className="muted">Устройство: {latest?.deviceId || 'ожидание ESP32'} · Последняя связь: {lastSeen}</p>
        </div>
        <div className="headerSide">
          <div className={`status ${latest ? 'online' : ''}`}>{latest ? 'Данные получены' : 'Ожидание данных'}</div>
          <button type="button" className="demoToggle" onClick={togglePlace} title="Где стоит улей">
            {place === 'indoor' ? 'Улей в помещении' : 'Улей на пасеке'}
          </button>
          <button type="button" className={`demoToggle ${demoOn ? 'on' : ''}`} onClick={toggleDemo}>
            {demoOn ? 'Все показатели' : 'Только подключённые'}
          </button>
        </div>
      </header>

      {storage === 'temporary' && <div className="warning">Подключи Upstash Redis в Vercel, чтобы история сохранялась постоянно.</div>}
      {error && <div className="warning">{error}</div>}
      <section className="grid">
        <Card label="Температура" value={latest?.temperatureC} unit="°C" ok={latest?.sht31Ok !== false} demo={d.temperatureC} />
        <Card label="Влажность" value={latest?.humidityPct} unit="%" ok={latest?.sht31Ok !== false} demo={d.humidityPct} />
        {outdoor?.live && <Card label="Снаружи (погода)" value={round(outdoor.t)} unit="°C" />}
        <Card label="Температура щупа" value={latest?.probeTemperatureC} unit="°C" ok={latest?.ds18b20Ok !== false} demo={d.probeTemperatureC} />
        <Card label="Вес" value={latest?.weightKg} unit="кг" ok={latest?.scaleOk !== false} demo={d.weightKg} />
        <Card label="Уровень звука" value={latest?.soundLevelDbfs} unit="dBFS" ok={latest?.microphoneOk !== false} demo={d.soundLevelDbfs} />
        <Card label="ИК‑канал A" value={latest?.irBeamACount} unit="срабатываний" />
        <Card label="ИК‑канал B" value={latest?.irBeamBCount} unit="срабатываний" />
        <Card label="Спутники GPS" value={latest?.satellites} ok={latest?.gpsValid !== false} demo={d.satellites} />
        <Card label="Сигнал Wi‑Fi" value={latest?.wifiRssi} unit="dBm" />
        <Card label="SHT31" value={yesNo(latest?.sht31Ok)} ok={latest?.sht31Ok !== false} demo={d.sht31Ok} />
        <Card label="DS18B20" value={yesNo(latest?.ds18b20Ok)} ok={latest?.ds18b20Ok !== false} demo={d.ds18b20Ok} />
        <Card label="HX711" value={yesNo(latest?.scaleOk)} ok={latest?.scaleOk !== false} demo={d.scaleOk} />
        <Card label="Калибровка весов" value={latest?.scaleCalibrated ? 'Готова' : 'Требуется'} ok={latest?.scaleCalibrated !== false} demo={d.scaleCalibrated} />
        <Card label="microSD" value={yesNo(latest?.microSdOk)} ok={latest?.microSdOk !== false} demo={d.microSdOk} />
        <Card label="LoRa" value={yesNo(latest?.loraOk)} ok={latest?.loraOk !== false} demo={d.loraOk} />
        <Card label="Микрофон" value={yesNo(latest?.microphoneOk)} ok={latest?.microphoneOk !== false} demo={d.microphoneOk} />
        <Card label="Прошивка" value={latest?.firmware || '—'} />
      </section>

      <section className="panel">
        <div className="panelHead">
          <h2>Графики</h2>
          <div className="seg" role="group" aria-label="Период">
            {[6, 24].map((h) => (
              <button key={h} type="button" className={rangeH === h ? 'active' : ''} onClick={() => setRangeH(h)}>{h} ч</button>
            ))}
          </div>
        </div>
        <div className="charts">
          <Chart title="Температура в улье" unit="°C" points={series.temperatureC} from={series.from} to={series.to} />
          <Chart title="Влажность в улье" unit="%" points={series.humidityPct} from={series.from} to={series.to} />
          <Chart title="Вес улья" unit="кг" points={series.weightKg} from={series.from} to={series.to} digits={2} />
          <Chart title="Температура щупа" unit="°C" points={series.probeTemperatureC} from={series.from} to={series.to} />
          <Chart title="Уровень звука" unit="dBFS" points={series.soundLevelDbfs} from={series.from} to={series.to} />
          {weather && <Chart title="Снаружи (погода)" unit="°C" points={series.outside} from={series.from} to={series.to} />}
        </div>
      </section>

      <section className="panel">
        <h2>Координаты{d.latitude && <em className="demoTag">последние известные</em>}</h2>
        <p>{latest?.gpsValid ? `${latest.latitude}, ${latest.longitude}` : 'GPS ещё не получил координаты. Для первого фикса вынеси антенну к окну или на улицу.'}</p>
      </section>

      <section className="panel">
        <details>
        <summary><h2>Последние измерения (таблица)</h2></summary>
        <div className="tableWrap">
          <table>
            <thead><tr><th>Время</th><th>°C</th><th>Щуп</th><th>Вес</th><th>Влажность</th><th>Звук</th><th>ИК A/B</th><th>GPS</th><th>Wi‑Fi</th></tr></thead>
            <tbody>
              {history.length ? history.slice(0, 50).map((row, index) => (
                <tr key={`${row.receivedAt}-${index}`}>
                  <td>{new Date(row.receivedAt).toLocaleTimeString('ru-RU')}</td>
                  <td>{mark(row, 'temperatureC', `${row.temperatureC ?? '—'}`)}</td>
                  <td>{mark(row, 'probeTemperatureC', `${row.probeTemperatureC ?? '—'}°C`)}</td>
                  <td>{mark(row, 'weightKg', `${row.weightKg ?? '—'} кг`)}</td>
                  <td>{mark(row, 'humidityPct', `${row.humidityPct ?? '—'}%`)}</td>
                  <td>{mark(row, 'soundLevelDbfs', `${row.soundLevelDbfs ?? '—'} dBFS`)}</td>
                  <td>{row.irBeamACount ?? 0}/{row.irBeamBCount ?? 0}</td>
                  <td>{mark(row, 'gpsValid', row.gpsValid ? 'OK' : '—')}</td>
                  <td>{row.wifiRssi ?? '—'} dBm</td>
                </tr>
              )) : <tr><td colSpan="9">Пока данных нет</td></tr>}
            </tbody>
          </table>
        </div>
        </details>
        {demoOn && (anyDemo || history.some((row) => Object.keys(row.demo || {}).length)) && (
          <p className="muted footnote">Часть показателей смоделирована, пока подключаются датчики.</p>
        )}
      </section>
    </main>
  );
}
