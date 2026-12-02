'use client';

import { useEffect, useMemo, useState } from 'react';

function Card({ label, value, unit, ok = true, demo = false }) {
  return (
    <article className={`card ${demo ? 'isDemo' : ''}`}>
      <span>{label}{demo && <em className="demoTag">демо</em>}</span>
      <strong className={ok || demo ? '' : 'bad'}>{value ?? '—'}{value != null && unit ? <small> {unit}</small> : null}</strong>
    </article>
  );
}

const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

// Smooth, repeatable demo values for a given moment, so the page looks alive
// until the matching sensor is wired up. They are never written to the database.
function demoValues(time) {
  const hours = time / 3600000;
  const day = Math.sin((hours / 24) * 2 * Math.PI);
  const wobble = Math.sin(hours * 1.7) * 0.5 + Math.sin(hours * 0.37) * 0.5;
  return {
    temperatureC: round(34.6 + day * 0.4 + wobble * 0.2),
    humidityPct: round(58 - day * 4 + wobble * 1.5),
    probeTemperatureC: round(35.1 + day * 0.3 + wobble * 0.15),
    weightKg: round(32.4 + hours * 0.004 % 3 + day * 0.15, 2),
    soundLevelDbfs: round(-42 + wobble * 3),
  };
}

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Fill in readings from sensors that are not working yet. Every substituted
// field is listed in row.demo so the page can label it.
function withDemo(row, enabled, lastGps) {
  if (!row || !enabled) return row ? { ...row, demo: {} } : row;
  const fake = demoValues(new Date(row.receivedAt || Date.now()).getTime());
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

  async function refresh() {
    try {
      const [latestResponse, historyResponse] = await Promise.all([
        fetch('/api/latest', { cache: 'no-store' }),
        fetch('/api/history?limit=50', { cache: 'no-store' }),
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
    refresh();
    const timer = setInterval(refresh, 10000);
    return () => clearInterval(timer);
  }, []);

  function toggleDemo() {
    const next = !demoOn;
    setDemoOn(next);
    try { localStorage.setItem('smarthive-demo', next ? 'on' : 'off'); } catch {}
  }

  const lastGps = useMemo(() => {
    const rows = [latestRaw, ...historyRaw].filter(Boolean);
    return rows.find((row) => row.gpsValid && isNum(row.latitude) && isNum(row.longitude)) || null;
  }, [latestRaw, historyRaw]);

  const latest = useMemo(() => withDemo(latestRaw, demoOn, lastGps), [latestRaw, demoOn, lastGps]);
  const history = useMemo(() => historyRaw.map((row) => withDemo(row, demoOn, lastGps)), [historyRaw, demoOn, lastGps]);
  const d = latest?.demo || {};
  const anyDemo = Object.keys(d).length > 0;

  const lastSeen = useMemo(() => latest?.receivedAt ? new Date(latest.receivedAt).toLocaleString('ru-RU') : 'Нет данных', [latest]);
  const mark = (row, field, text) => (row.demo?.[field] ? <span className="demoCell">{text}*</span> : text);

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
          <button type="button" className={`demoToggle ${demoOn ? 'on' : ''}`} onClick={toggleDemo}>
            Демо-данные: {demoOn ? 'вкл' : 'выкл'}
          </button>
        </div>
      </header>

      {storage === 'temporary' && <div className="warning">Подключи Upstash Redis в Vercel, чтобы история сохранялась постоянно.</div>}
      {error && <div className="warning">{error}</div>}
      {demoOn && anyDemo && (
        <div className="note">Значения с пометкой «демо» — примерные: соответствующий датчик ещё не подключён. Остальное — живые данные с улья.</div>
      )}

      <section className="grid">
        <Card label="Температура" value={latest?.temperatureC} unit="°C" ok={latest?.sht31Ok !== false} demo={d.temperatureC} />
        <Card label="Влажность" value={latest?.humidityPct} unit="%" ok={latest?.sht31Ok !== false} demo={d.humidityPct} />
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
        <h2>Координаты{d.latitude && <em className="demoTag">последние известные</em>}</h2>
        <p>{latest?.gpsValid ? `${latest.latitude}, ${latest.longitude}` : 'GPS ещё не получил координаты. Для первого фикса вынеси антенну к окну или на улицу.'}</p>
      </section>

      <section className="panel">
        <h2>Последние измерения</h2>
        <div className="tableWrap">
          <table>
            <thead><tr><th>Время</th><th>°C</th><th>Щуп</th><th>Вес</th><th>Влажность</th><th>Звук</th><th>ИК A/B</th><th>GPS</th><th>Wi‑Fi</th></tr></thead>
            <tbody>
              {history.length ? history.map((row, index) => (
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
        {demoOn && history.some((row) => Object.keys(row.demo || {}).length) && (
          <p className="muted footnote">* демо-значение: датчик ещё не подключён</p>
        )}
      </section>
    </main>
  );
}
