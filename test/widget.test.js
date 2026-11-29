import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent, validateWidgetImage } from '@gladysassistant/integration-sdk';
import {
  FORM_FIELDS,
  NUDGE_MIN_INTERVAL_MS,
  PICTURE_KEYS,
  SLEEP_TIMER_FIELD,
  WIDGET_ACTIONS,
  buildAirContent,
  buildControlsContent,
  createWidgetNudger,
  durationText,
  handleWidgetAction,
  heatingCommand,
  humidificationCommand,
  ventilationCommand,
  widgetImage,
} from '../src/capabilities/widget.js';
import { describeModel } from '../src/dyson/models.js';
import { commandFor } from '../src/devices/fan.js';
import { createFakeTimers } from './helpers/fakeMqtt.js';

const ID = 'ext:dyson:fan:S1';
const feature = (key) => `${ID}:${key}`;

const PURE_INFO = {
  model: describeModel('527K'),
  status: { transport: 'local', degraded: false, message: null },
  productState: {
    fpwr: 'ON',
    auto: 'OFF',
    fnsp: '0006',
    oson: 'OION',
    nmod: 'OFF',
    fdir: 'OFF',
    hmod: 'HEAT',
    hmax: '2950',
    hflr: '0008',
    cflr: '0050',
    sltm: '0030',
  },
  level: 'poor',
  readings: {
    pm25: 40,
    pm10: 20,
    voc: 1,
    no2: 7,
    formaldehyde: 0.02,
    temperature: 21.5,
    humidity: 45,
  },
  levels: { pm25: 'fair', pm10: 'good', voc: 'good', no2: 'poor' },
  features: Object.fromEntries(
    [
      'power',
      'auto',
      'speed',
      'temperature',
      'humidity',
      'pm25',
      'pm10',
      'voc',
      'no2',
      'formaldehyde',
    ].map((key) => [key, feature(key)]),
  ),
};

const dysonWith = (info) => ({
  deviceInfo: (id) => (id === ID ? info : null),
  refreshed: [],
  async refreshDevice(id) {
    this.refreshed.push(id);
    return id === ID;
  },
});

const byType = (content, type) => content.components.filter((c) => c.type === type);

test('air widget of a 2018+ device: six live tiles coloured by level — rendered as sent', () => {
  const content = buildAirContent(dysonWith(PURE_INFO), { settings: { device: ID } });

  assert.deepEqual(validateWidgetContent(content), []);
  const tiles = byType(content, 'value');
  assert.deepEqual(
    tiles.map((c) => c.device_feature),
    ['pm25', 'pm10', 'voc', 'no2', 'temperature', 'humidity'].map(feature),
  );
  assert.deepEqual(
    tiles.map((c) => c.color),
    ['info', 'success', 'success', 'warning', undefined, undefined],
    'each pollutant tile has the colour of its own level',
  );
  const items = byType(content, 'status')[0].items;
  assert.deepEqual(
    items.map((item) => item.value),
    [
      { en: 'Poor', fr: 'Mauvaise', de: 'Schlecht', es: 'Mala' },
      '0.02 mg/m³',
      { en: 'Local', fr: 'Locale', de: 'Lokal', es: 'Local' },
      '8 %',
      '50 %',
    ],
    'formaldehyde finds no tile: it goes to the status list; the filters follow the connection',
  );
  assert.deepEqual(
    items.slice(3).map((item) => [item.label.en, item.color]),
    [
      ['HEPA filter', 'warning'],
      ['Carbon filter', 'neutral'],
    ],
    'a filter under 10 % is a warning',
  );
  assert.deepEqual(
    byType(content, 'button').map((b) => b.action.key),
    ['refresh'],
  );
});

test('controls widget: a drawing of the product, air lines while the fan runs', () => {
  const pictureOf = (info, settings = {}) =>
    byType(
      buildControlsContent(dysonWith(info), { settings: { device: ID, ...settings } }),
      'image',
    );

  assert.deepEqual(pictureOf(PURE_INFO), [
    {
      type: 'image',
      key: 'dyson-hot-cool-on-v1',
      alt: 'Dyson Purifier Hot+Cool Formaldehyde',
      fit: 'contain',
    },
  ]);
  const off = { ...PURE_INFO, productState: { ...PURE_INFO.productState, fpwr: 'OFF' } };
  assert.equal(pictureOf(off)[0].key, 'dyson-hot-cool-off-v1');
  const lost = { ...PURE_INFO, status: { transport: 'unreachable', degraded: false } };
  assert.equal(pictureOf(lost)[0].key, 'dyson-hot-cool-off-v1', 'not known to run');
  const link = { ...PURE_INFO, model: describeModel('475'), productState: { fmod: 'FAN' } };
  assert.equal(pictureOf(link)[0].key, 'dyson-tower-on-v1');
  assert.deepEqual(pictureOf(PURE_INFO, { picture: false }), [], 'the setting hides it');
  assert.equal(pictureOf(PURE_INFO, { picture: true }).length, 1);
});

test('the pictures: every key served, as the core accepts it; nothing else', async () => {
  assert.equal(PICTURE_KEYS.length, 10, 'five silhouettes, fan on and off');
  for (const key of PICTURE_KEYS) {
    assert.match(key, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.deepEqual(validateWidgetImage(await widgetImage(key)), [], key);
  }
  for (const model of ['455', '469', '475', '438', '520', '527', '358', '664']) {
    const picture = describeModel(model).picture;
    assert.ok(PICTURE_KEYS.includes(`dyson-${picture}-on-v1`), model);
  }
  await assert.rejects(widgetImage('dyson-../../etc/passwd-on-v1'), /Unknown widget image/);
  await assert.rejects(widgetImage('cleaning-map'), /Unknown widget image/);
});

test('controls widget: the oscillation row gives the angle', () => {
  const content = buildControlsContent(
    dysonWith({
      ...PURE_INFO,
      model: describeModel('438'),
      productState: { fpwr: 'ON', oson: 'ON', ancp: 'CUST', osal: '0198', osau: '0243' },
    }),
    { settings: { device: ID } },
  );
  const row = byType(content, 'status')[0].items.find((item) => item.label.en === 'Oscillation');
  assert.deepEqual(row.value, {
    en: 'On · 45°',
    fr: 'Activé · 45°',
    de: 'Ein · 45°',
    es: 'Activado · 45°',
  });
});

test('a Link device that is off, through the cloud fallback', () => {
  const info = {
    model: describeModel('475'),
    status: { transport: 'cloud', degraded: true, message: null },
    productState: { fmod: 'OFF', filf: '0300' },
    level: null,
    features: { power: feature('power'), voc: feature('voc') },
  };

  const air = buildAirContent(dysonWith(info), { settings: { device: ID } });
  assert.deepEqual(validateWidgetContent(air), []);
  assert.equal(byType(air, 'value')[0].color, undefined, 'no reading yet: no colour');
  const airItems = byType(air, 'status')[0].items;
  assert.deepEqual(airItems[0].value, {
    en: 'Dyson cloud (fallback)',
    fr: 'Cloud Dyson (secours)',
    de: 'Dyson-Cloud (Ersatzweg)',
    es: 'Nube de Dyson (respaldo)',
  });
  assert.equal(airItems[1].value, '300 h', 'the Link filter, in hours');

  const controls = buildControlsContent(dysonWith(info), { settings: { device: ID } });
  assert.deepEqual(validateWidgetContent(controls), []);
  assert.deepEqual(byType(controls, 'value')[0].value, {
    en: 'Off',
    fr: 'Éteint',
    de: 'Aus',
    es: 'Apagado',
  });
  const items = byType(controls, 'status')[0].items;
  assert.deepEqual(
    items.map((item) => item.value),
    [
      {
        en: 'Dyson cloud (fallback)',
        fr: 'Cloud Dyson (secours)',
        de: 'Dyson-Cloud (Ersatzweg)',
        es: 'Nube de Dyson (respaldo)',
      },
    ],
  );
  assert.deepEqual(byType(controls, 'button')[0].label, {
    en: 'Turn on',
    fr: 'Allumer',
    de: 'Einschalten',
    es: 'Encender',
  });
});

test('an unreachable device shows its connection only', () => {
  const info = {
    ...PURE_INFO,
    status: { transport: 'unreachable', degraded: false },
    level: null,
    levels: {},
    readings: {},
  };
  for (const build of [buildAirContent, buildControlsContent]) {
    const content = build(dysonWith(info), { settings: { device: ID } });
    assert.deepEqual(validateWidgetContent(content), []);
    assert.deepEqual(
      byType(content, 'status')[0].items.map((item) => item.label.en),
      ['Connection'],
    );
  }
});

test('no device chosen, or an unknown one: a message', () => {
  for (const build of [buildAirContent, buildControlsContent]) {
    for (const settings of [{}, { device: 'ext:dyson:fan:GONE' }, undefined]) {
      const content = build(dysonWith(PURE_INFO), { settings });
      assert.deepEqual(validateWidgetContent(content), []);
      assert.equal(content.components[0].type, 'text');
    }
  }
});

test('the refresh button asks the device for its readings', async () => {
  const dyson = dysonWith(PURE_INFO);

  const toast = await handleWidgetAction(dyson, { actionKey: 'refresh', params: { device: ID } });
  assert.deepEqual(toast, {
    en: 'Readings requested.',
    fr: 'Relevés demandés.',
    de: 'Messwerte angefordert.',
    es: 'Lecturas solicitadas.',
  });
  assert.deepEqual(dyson.refreshed, [ID]);

  const unreachable = await handleWidgetAction(dyson, {
    actionKey: 'refresh',
    params: { device: 'other' },
  });
  assert.match(unreachable.en, /unreachable/);
  await assert.rejects(handleWidgetAction(dyson, { actionKey: 'nope', params: {} }), /Unknown/);
});

test('the control buttons change the device, from the state at the tap', async () => {
  const commands = [];
  const dyson = {
    async command(device, key, valueOf) {
      if (device !== ID) {
        return false;
      }
      commands.push([key, valueOf({ fpwr: 'ON', auto: 'OFF', fnsp: '0004' })]);
      return true;
    },
  };
  const tap = (actionKey, value) =>
    handleWidgetAction(dyson, {
      actionKey,
      params: value === undefined ? { device: ID } : { device: ID, value },
    });

  assert.equal(await tap('power', 0), undefined, 'no toast: the refetched widget shows it');
  await tap('auto', 1);
  await tap('auto', 0);
  await tap('speed_up');
  await tap('speed_down');
  await tap('oscillation', 1);
  await tap('night_mode', '1');
  await tap('airflow', 1);
  assert.deepEqual(commands, [
    ['power', 0],
    ['auto', 1],
    ['auto', 0],
    ['speed', 5],
    ['speed', 3],
    ['oscillation', 1],
    ['night-mode', 1],
    ['airflow-direction', 1],
  ]);

  const unreachable = await handleWidgetAction(dyson, {
    actionKey: 'power',
    params: { device: 'other', value: 1 },
  });
  assert.match(unreachable.fr, /injoignable/);
});

test('off, Auto and the speeds of the form turn the device on, like the mode list', async () => {
  const off = { fpwr: 'OFF', auto: 'ON', fnsp: 'AUTO', oson: 'OFF', fdir: 'ON', nmod: 'OFF' };
  const tp04 = controlsOf({ ...PURE_INFO, model: describeModel('438'), productState: off });

  const auto = buttonOf(tp04, 'auto');
  assert.deepEqual([auto.style, auto.action.params.value], ['secondary', 1], 'not running: empty');
  assert.equal(fieldsOf(buttonOf(tp04, 'ventilation')).speed.default, undefined);

  const sent = async (model, state) => {
    let data;
    await handleWidgetAction(
      {
        async command(_device, key, valueOf) {
          data = commandFor(model, key, valueOf(state), state);
          return true;
        },
      },
      { actionKey: 'auto', params: { device: ID, value: 1 } },
    );
    return data;
  };
  assert.deepEqual(await sent(describeModel('438'), off), { fpwr: 'ON', auto: 'ON' });
  assert.deepEqual(await sent(describeModel('475'), { fmod: 'OFF' }), { fmod: 'AUTO' });

  // The speed list shows none while off: the one it would restart at is sent.
  assert.deepEqual(ventilationCommand(describeModel('438'), off, { speed: 'auto' }), {
    fpwr: 'ON',
    auto: 'ON',
  });
  const manualOff = { ...off, auto: 'OFF', fnsp: '0004' };
  assert.deepEqual(ventilationCommand(describeModel('438'), manualOff, { speed: '4' }), {
    fpwr: 'ON',
    auto: 'OFF',
    fnsp: '0004',
  });
});

test('a speed step past the ends, or in auto, changes nothing', async () => {
  const valueAt = async (actionKey, fnsp) => {
    let value;
    await handleWidgetAction(
      {
        async command(_device, _key, valueOf) {
          value = valueOf({ fpwr: 'ON', fnsp });
          return true;
        },
      },
      { actionKey, params: { device: ID } },
    );
    return value;
  };
  assert.equal(await valueAt('speed_up', '0010'), null);
  assert.equal(await valueAt('speed_down', '0001'), null);
  assert.equal(await valueAt('speed_up', 'AUTO'), null);
});

test('widget nudges: paced under the core limit, the ones in between held, never lost', () => {
  const timers = createFakeTimers();
  let clock = 1000;
  const sent = [];
  const nudger = createWidgetNudger((key) => sent.push([key, clock]), {
    timers,
    now: () => clock,
  });

  nudger.nudge('dyson_controls');
  assert.deepEqual(sent, [['dyson_controls', 1000]], 'the first nudge goes at once');

  clock += 3000; // a command answered 3 s after a sensor nudge
  nudger.nudge('dyson_controls');
  nudger.nudge('dyson_controls');
  assert.equal(sent.length, 1, 'held: the core would drop it');
  assert.equal(timers.timeouts.size, 1, 'one held nudge for any number of changes');
  assert.equal([...timers.timeouts.values()][0].ms, NUDGE_MIN_INTERVAL_MS - 3000);

  nudger.nudge('dyson_air');
  assert.deepEqual(sent.at(-1), ['dyson_air', 4000], 'each widget key has its own pace');

  clock = 1000 + NUDGE_MIN_INTERVAL_MS;
  timers.runTimeouts(NUDGE_MIN_INTERVAL_MS - 3000);
  assert.deepEqual(sent.at(-1), ['dyson_controls', clock], 'the held nudge is sent at the end');

  clock += NUDGE_MIN_INTERVAL_MS;
  nudger.nudge('dyson_controls');
  assert.deepEqual(sent.at(-1), ['dyson_controls', clock], 'after a quiet period: at once again');

  clock += 1000;
  nudger.nudge('dyson_controls');
  nudger.stop();
  assert.equal(timers.timeouts.size, 0, 'stop drops the held nudges');
});

test('widget nudges: a refused nudge (socket down) never throws', () => {
  const nudger = createWidgetNudger(() => {
    throw new Error('not connected');
  });
  assert.doesNotThrow(() => nudger.nudge('dyson_air'));
});

test('the sleep timer form goes through the set_sleep_timer scene action', async () => {
  const sent = [];
  const dyson = {
    deviceInfo: (id) => (id === ID ? PURE_INFO : null),
    async sendToDevice(device, data) {
      sent.push([device, data]);
      return { sent: device === ID, transport: 'local' };
    },
  };
  const tap = (values, device = ID) =>
    handleWidgetAction(dyson, {
      actionKey: WIDGET_ACTIONS.SLEEP_TIMER,
      params: { device },
      values,
    });

  assert.deepEqual(await tap({ [SLEEP_TIMER_FIELD]: 45 }), {
    en: 'Sleep timer: 45 min.',
    fr: 'Minuterie : 45 min.',
    de: 'Ausschalt-Timer: 45 Min.',
    es: 'Temporizador de apagado: 45 min.',
  });
  assert.deepEqual(await tap({ [SLEEP_TIMER_FIELD]: 0 }), {
    en: 'Sleep timer cancelled.',
    fr: 'Minuterie annulée.',
    de: 'Ausschalt-Timer abgebrochen.',
    es: 'Temporizador de apagado cancelado.',
  });
  assert.deepEqual(sent, [
    [ID, { sltm: '0045' }],
    [ID, { sltm: 'OFF' }],
  ]);
  assert.match((await tap({ [SLEEP_TIMER_FIELD]: 30 }, 'other')).fr, /injoignable/);
});

test('a core that dropped the form gets an explanation, nothing is sent', async () => {
  const sent = [];
  const dyson = {
    deviceInfo: () => PURE_INFO,
    async sendToDevice(device, data) {
      sent.push(data);
      return { sent: true, transport: 'local' };
    },
  };
  for (const values of [undefined, {}, { [SLEEP_TIMER_FIELD]: 'abc' }]) {
    const message = await handleWidgetAction(dyson, {
      actionKey: WIDGET_ACTIONS.SLEEP_TIMER,
      params: { device: ID },
      values,
    });
    assert.match(message.en, /Gladys 5\.2/);
    assert.match(message.fr, /Gladys 5\.2/);
  }
  assert.deepEqual(sent, []);
});

// --- The controls widget: one remote, every control in four buttons -----------

const LOCAL = { en: 'Local', fr: 'Locale', de: 'Lokal', es: 'Local' };
const ON = { en: 'On', fr: 'Activé', de: 'Ein', es: 'Activado' };
const controlsOf = (info, options) =>
  buildControlsContent(dysonWith(info), { settings: { device: ID } }, options);
const rowsOf = (content) =>
  byType(content, 'status')[0].items.map((item) => [item.label.en, item.value]);
const buttonOf = (content, key) => byType(content, 'button').find((b) => b.action.key === key);
const fieldsOf = (button) =>
  Object.fromEntries(button.action.fields.map((field) => [field.key, field]));

test('controls widget of a Hot+Cool: fan and timer tiles, the room, settings, four buttons', () => {
  const content = controlsOf(PURE_INFO);

  assert.deepEqual(validateWidgetContent(content), []);
  assert.deepEqual(
    content.components.map((c) => c.type),
    ['gauge', 'value', 'image', 'status', 'button', 'button', 'button', 'button'],
    'the whole budget: 8 components',
  );
  assert.equal(byType(content, 'gauge')[0].device_feature, feature('speed'));
  assert.deepEqual(byType(content, 'value')[0], {
    type: 'value',
    label: { en: 'Sleep timer', fr: 'Minuterie', de: 'Ausschalt-Timer', es: 'Temporizador' },
    icon: 'clock',
    value: '30 min',
    color: 'primary',
  });
  assert.deepEqual(
    rowsOf(content),
    [
      ['Temperature', { en: '21.5 °C', fr: '21,5 °C', de: '21,5 °C', es: '21,5 °C' }],
      ['Humidity', '45 %'],
      ['Oscillation', ON],
      ['Airflow', { en: 'Back', fr: 'Arrière', de: 'Hinten', es: 'Atrás' }],
      ['Heating', { en: '21.9 °C', fr: '21,9 °C', de: '21,9 °C', es: '21,9 °C' }],
      ['Connection', LOCAL],
    ],
    'no air quality, pollutant, filter nor timer row: the air widget and the tile show them',
  );
  assert.deepEqual(
    byType(content, 'button').map((b) => [b.action.key, b.style, b.action.params]),
    [
      ['power', 'secondary', { device: ID, value: 0 }],
      ['heating', 'primary', { device: ID }],
      ['ventilation', 'secondary', { device: ID }],
      ['night_mode', 'secondary', { device: ID, value: 1 }],
    ],
    'the heating form second, filled while it heats',
  );

  const heating = fieldsOf(buttonOf(content, 'heating'));
  assert.deepEqual(
    Object.values(heating).map((f) => [f.key, f.type, f.default]),
    [
      ['heating', 'boolean', true],
      ['target_temperature', 'number', 22],
    ],
  );
  assert.deepEqual([heating.target_temperature.min, heating.target_temperature.max], [1, 37]);

  const ventilation = fieldsOf(buttonOf(content, 'ventilation'));
  assert.deepEqual(
    Object.values(ventilation).map((f) => [f.key, f.type, f.default]),
    [
      ['speed', 'select', '6'],
      ['oscillation', 'select', 'on'],
      ['airflow', 'select', 'back'],
      ['sleep_timer', 'select', 'keep'],
    ],
    'four fields at most, pre-filled with the state',
  );
  assert.deepEqual(
    ventilation.speed.options.map((o) => o.value),
    ['auto', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  );
  assert.deepEqual(
    ventilation.oscillation.options.map((o) => o.value),
    ['off', 'on', '45', '90', '180', '350'],
    'a width set elsewhere: an "on" entry keeps it',
  );
  assert.deepEqual(ventilation.sleep_timer.options[0].label.fr, 'En cours · 30 min');
  assert.deepEqual(
    ventilation.sleep_timer.options.map((o) => o.value),
    [
      'keep',
      'off',
      '15',
      '30',
      '45',
      '60',
      '90',
      '120',
      '180',
      '240',
      '300',
      '360',
      '420',
      '480',
      '540',
    ],
  );
});

test('controls widget: the second button follows the model', () => {
  // A TP04 only blows: the auto mode, in one tap.
  const tp04 = controlsOf({
    ...PURE_INFO,
    model: describeModel('438'),
    productState: { fpwr: 'ON', auto: 'ON', fnsp: 'AUTO', oson: 'OFF', fdir: 'ON', nmod: 'ON' },
  });
  assert.deepEqual(validateWidgetContent(tp04), []);
  assert.deepEqual(
    byType(tp04, 'button').map((b) => [b.action.key, b.style, b.action.params.value]),
    [
      ['power', 'secondary', 0],
      ['auto', 'primary', 0],
      ['ventilation', 'secondary', undefined],
      ['night_mode', 'primary', 0],
    ],
    'a switch that is on is filled, a tap switches it',
  );
  assert.deepEqual(
    rowsOf(tp04).slice(-2),
    [
      ['Night mode', ON],
      ['Connection', LOCAL],
    ],
    'the night mode, while on, just before the connection',
  );
  const tp04Fields = fieldsOf(buttonOf(tp04, 'ventilation'));
  assert.deepEqual(
    [tp04Fields.speed.default, tp04Fields.oscillation.default, tp04Fields.airflow.default],
    ['auto', 'off', 'front'],
  );
  assert.deepEqual(
    tp04Fields.oscillation.options.map((o) => o.value),
    ['off', '45', '90', '180', '350'],
  );

  // A humidifier: the humidification form; one-way airflow, oscillation on/off.
  const humidifier = controlsOf({
    ...PURE_INFO,
    model: describeModel('358'),
    productState: { fpwr: 'ON', auto: 'OFF', fnsp: '0003', oson: 'OIOF', hume: 'OFF' },
  });
  assert.deepEqual(validateWidgetContent(humidifier), []);
  const humidification = buttonOf(humidifier, 'humidification');
  assert.equal(humidification.style, 'secondary');
  assert.deepEqual(
    humidification.action.fields.map((field) => field.key),
    ['humidification', 'auto_humidity', 'target_humidity', 'water_hardness'],
  );
  assert.deepEqual(humidification.action.fields[0].default, false);
  const fields = fieldsOf(buttonOf(humidifier, 'ventilation'));
  assert.deepEqual(Object.keys(fields), ['speed', 'oscillation', 'airflow', 'sleep_timer']);
  assert.deepEqual([fields.oscillation.type, fields.oscillation.default], ['boolean', false]);
  assert.equal(fields.sleep_timer.default, 'off', 'no timer runs');
  assert.ok(!rowsOf(humidifier).some(([label]) => label === 'Night mode'), 'off: no row');

  // A Link tower: the auto mode too, no airflow.
  const link = controlsOf({
    ...PURE_INFO,
    model: describeModel('475'),
    productState: { fmod: 'FAN', fnsp: '0004', oson: 'ON' },
  });
  assert.deepEqual(validateWidgetContent(link), []);
  assert.deepEqual(
    byType(link, 'button').map((b) => b.action.key),
    ['power', 'auto', 'ventilation', 'night_mode'],
  );
  assert.deepEqual(Object.keys(fieldsOf(buttonOf(link, 'ventilation'))), [
    'speed',
    'oscillation',
    'sleep_timer',
  ]);
});

test('controls widget: the fan tile says off or auto, where the speed is the last manual one', () => {
  const tilesAt = (productState) =>
    controlsOf({ ...PURE_INFO, productState }).components.filter(
      (c) => c.type === 'value' || c.type === 'gauge',
    );

  const off = tilesAt({ fpwr: 'OFF', auto: 'OFF', fnsp: '0003' });
  assert.deepEqual(off[0], {
    type: 'value',
    label: { en: 'Fan', fr: 'Ventilateur', de: 'Ventilator', es: 'Ventilador' },
    icon: 'power',
    value: { en: 'Off', fr: 'Éteint', de: 'Aus', es: 'Apagado' },
    color: 'neutral',
  });
  assert.deepEqual(
    [off[1].value, off[1].color],
    [{ en: 'Inactive', fr: 'Inactive', de: 'Inaktiv', es: 'Inactivo' }, 'neutral'],
    'grey when no timer runs',
  );
  const auto = tilesAt({ fpwr: 'ON', auto: 'ON', fnsp: 'AUTO' });
  assert.deepEqual([auto[0].value, auto[0].color], ['Auto', 'primary']);
  assert.equal(tilesAt({ fpwr: 'ON', auto: 'OFF', fnsp: '0003' })[0].type, 'gauge');
});

test('controls widget: the sleep timer counts down, and the widget comes back each minute', () => {
  const t0 = 1_000_000;
  const at = (sleepTimerEndsAt, now = t0) =>
    controlsOf({ ...PURE_INFO, sleepTimerEndsAt }, { now: () => now });
  const timerTile = (content) => byType(content, 'value')[0];

  const running = at(t0 + 38 * 60000);
  assert.deepEqual([timerTile(running).value, timerTile(running).color], ['38 min', 'primary']);
  assert.equal(running.ttl_seconds, 61, 'refetched once the shown minute changes');

  const long = at(t0 + 65 * 60000 - 30000);
  assert.equal(timerTile(long).value, '1 h 05');
  assert.equal(long.ttl_seconds, 31);
  assert.equal(
    fieldsOf(buttonOf(long, 'ventilation')).sleep_timer.options[0].label.en,
    'Running · 1 h 05',
  );

  for (const ended of [at(t0 - 1), at(null)]) {
    assert.deepEqual(validateWidgetContent(ended), []);
    assert.equal(timerTile(ended).color, 'neutral', 'ended, or cancelled');
    assert.equal(ended.ttl_seconds, 120);
    const timer = fieldsOf(buttonOf(ended, 'ventilation')).sleep_timer;
    assert.equal(timer.default, 'off');
    assert.ok(!timer.options.some((o) => o.value === 'keep'));
  }

  assert.deepEqual([15, 59, 60, 90, 125, 540].map(durationText), [
    '15 min',
    '59 min',
    '1 h',
    '1 h 30',
    '2 h 05',
    '9 h',
  ]);
});

test('the ventilation form sends only what differs from the state, in one order', () => {
  const tp04 = describeModel('438');
  const manual = { fpwr: 'ON', auto: 'OFF', fnsp: '0006', oson: 'OFF', fdir: 'ON', sltm: 'OFF' };
  const asOpened = { speed: '6', oscillation: 'off', airflow: 'front', sleep_timer: 'off' };
  const send = (values, state = manual, model = tp04) => ventilationCommand(model, state, values);

  assert.deepEqual(send(asOpened), {}, 'sent as it opened: nothing');
  assert.deepEqual(send({ ...asOpened, speed: 'auto' }), { fpwr: 'ON', auto: 'ON' });
  assert.deepEqual(send({ ...asOpened, speed: '3' }, { ...manual, auto: 'ON', fnsp: 'AUTO' }), {
    fpwr: 'ON',
    auto: 'OFF',
    fnsp: '0003',
  });
  assert.deepEqual(send({ ...asOpened, oscillation: '90', airflow: 'back', sleep_timer: '45' }), {
    oson: 'ON',
    ancp: 'CUST',
    osal: '0135',
    osau: '0225',
    fdir: 'OFF',
    sltm: '0045',
  });
  const oscillating = { ...manual, oson: 'ON', ancp: '0090' };
  assert.deepEqual(send({ ...asOpened, oscillation: 'off' }, oscillating), { oson: 'OFF' });

  // A running timer: kept as is, or cancelled.
  const timed = { ...manual, sltm: '0030' };
  assert.deepEqual(send({ ...asOpened, sleep_timer: 'keep' }, timed), {});
  assert.deepEqual(send({ ...asOpened, sleep_timer: 'off' }, timed), { sltm: 'OFF' });

  // Each dialect: Link (fmod), idle oscillation values of the 2021+ models.
  const link = describeModel('475');
  assert.deepEqual(send({ speed: '4' }, { fmod: 'AUTO' }, link), { fmod: 'FAN', fnsp: '0004' });
  assert.deepEqual(send({ speed: 'auto' }, { fmod: 'FAN', fnsp: '0004' }, link), {
    fmod: 'AUTO',
  });
  const humidifier = describeModel('358');
  assert.deepEqual(send({ oscillation: true }, { oson: 'OIOF' }, humidifier), { oson: 'OION' });
  assert.deepEqual(send({ oscillation: false }, { oson: 'OIOF' }, humidifier), {});

  // What the model has not, or a value the form never offers: ignored.
  assert.deepEqual(send({ airflow: 'back' }, manual, link), {});
  assert.deepEqual(send({ speed: 'fast', oscillation: '33' }), {});
  assert.deepEqual(send({}), {});
});

test('the heating and humidification forms', () => {
  const hotCool = PURE_INFO.model;
  const state = PURE_INFO.productState; // heating, 21.9 °C
  assert.deepEqual(heatingCommand(hotCool, state, { heating: true, target_temperature: 22 }), {});
  assert.deepEqual(heatingCommand(hotCool, state, { heating: false, target_temperature: 22 }), {
    hmod: 'OFF',
  });
  assert.deepEqual(heatingCommand(hotCool, state, { heating: true, target_temperature: 24 }), {
    hmax: '2972',
  });
  assert.deepEqual(heatingCommand(describeModel('438'), state, { heating: false }), {});

  const humidifier = describeModel('358');
  assert.deepEqual(humidificationCommand(humidifier, { hume: 'OFF' }, { humidification: true }), {
    hume: 'HUMD',
  });
  assert.deepEqual(
    humidificationCommand(humidifier, { hume: 'HUMD' }, { humidification: true }),
    {},
  );
  assert.deepEqual(humidificationCommand(hotCool, {}, { humidification: true }), {});
});

test('a form goes to the device in one order, from the state at the tap', async () => {
  const applied = [];
  const dyson = {
    async apply(device, dataOf) {
      if (device !== ID) {
        return false;
      }
      applied.push(
        dataOf(
          { fpwr: 'ON', auto: 'OFF', fnsp: '0004', oson: 'OFF', fdir: 'ON', hmod: 'OFF' },
          describeModel('527'),
        ),
      );
      return true;
    },
  };
  const send = (actionKey, values, device = ID) =>
    handleWidgetAction(dyson, { actionKey, params: { device }, values });

  assert.equal(
    await send('ventilation', { speed: 'auto', oscillation: 'off', airflow: 'front' }),
    undefined,
    'no toast: the refetched widget shows it',
  );
  await send('heating', { heating: true, target_temperature: 20 });
  await send('humidification', { humidification: true });
  await send('ventilation', undefined);
  assert.deepEqual(applied, [{ fpwr: 'ON', auto: 'ON' }, { hmod: 'HEAT', hmax: '2932' }, {}, {}]);
  assert.match((await send('heating', { heating: true }, 'other')).fr, /injoignable/);
  assert.equal(FORM_FIELDS.TARGET_TEMPERATURE, 'target_temperature');
});

test('controls widget of a Big+Quiet: the tilt instead of the oscillation', () => {
  const content = controlsOf({
    ...PURE_INFO,
    model: describeModel('664'),
    productState: { fpwr: 'ON', auto: 'ON', oton: 'ON', anct: 'BRZE', otal: '0359', otau: '0359' },
  });
  assert.deepEqual(validateWidgetContent(content), []);
  const rows = rowsOf(content);
  assert.ok(!rows.some(([label]) => label === 'Oscillation'));
  assert.deepEqual(rows.find(([label]) => label === 'Tilt')[1], {
    en: 'Breeze',
    fr: 'Brise',
    de: 'Brise',
    es: 'Brisa',
  });
  const fields = fieldsOf(buttonOf(content, 'ventilation'));
  assert.deepEqual(Object.keys(fields), ['speed', 'tilt', 'sleep_timer']);
  assert.deepEqual(
    [fields.tilt.default, fields.tilt.options.map((o) => o.value)],
    ['breeze', ['0', '25', '50', 'breeze']],
  );

  const tilted = { fpwr: 'ON', oton: 'ON', anct: 'BRZE', otal: '0359', otau: '0359' };
  const send = (values) => ventilationCommand(describeModel('664'), tilted, values);
  assert.deepEqual(send({ tilt: 'breeze' }), {}, 'as it opened');
  assert.deepEqual(send({ tilt: '25' }), { oton: 'OFF', anct: 'CUST', otal: '0025', otau: '0025' });
  assert.deepEqual(send({ oscillation: true }), {}, 'no oscillation on the Big+Quiet');
});

test('controls widget of a Hot+Cool Link: the jet focus takes the airflow slot', () => {
  const content = controlsOf({
    ...PURE_INFO,
    model: describeModel('455'),
    productState: { fmod: 'FAN', fnsp: '0004', oson: 'OFF', ffoc: 'ON', hmod: 'OFF' },
  });
  assert.deepEqual(validateWidgetContent(content), []);
  assert.deepEqual(rowsOf(content).find(([label]) => label === 'Airflow')[1], {
    en: 'Focused',
    fr: 'Concentré',
    de: 'Gebündelt',
    es: 'Concentrado',
  });
  const fields = fieldsOf(buttonOf(content, 'ventilation'));
  assert.deepEqual(Object.keys(fields), ['speed', 'oscillation', 'focus', 'sleep_timer']);
  assert.equal(fields.focus.default, 'focused');
  assert.deepEqual(
    ventilationCommand(describeModel('455'), { ffoc: 'ON' }, { focus: 'diffused' }),
    { ffoc: 'OFF' },
  );
  assert.deepEqual(
    ventilationCommand(describeModel('455'), { ffoc: 'ON' }, { focus: 'focused' }),
    {},
  );
});

test('controls widget of a humidifier: the humidity it aims for, and its form', () => {
  const humidifier = describeModel('358');
  const state = { fpwr: 'ON', hume: 'HUMD', haut: 'OFF', humt: '0045', rect: '0050', wath: '2025' };
  const content = controlsOf({ ...PURE_INFO, model: humidifier, productState: state });
  assert.deepEqual(validateWidgetContent(content), []);
  assert.equal(rowsOf(content).find(([label]) => label === 'Humidification')[1], '45 %');
  const auto = controlsOf({
    ...PURE_INFO,
    model: humidifier,
    productState: { ...state, haut: 'ON' },
  });
  assert.deepEqual(rowsOf(auto).find(([label]) => label === 'Humidification')[1], {
    en: 'Auto · 50 %',
    fr: 'Auto · 50 %',
    de: 'Auto · 50 %',
    es: 'Auto · 50 %',
  });

  const form = fieldsOf(buttonOf(content, 'humidification'));
  assert.deepEqual(
    Object.values(form).map((field) => [field.key, field.default]),
    [
      ['humidification', true],
      ['auto_humidity', false],
      ['target_humidity', 45],
      ['water_hardness', 'soft'],
    ],
  );
  assert.deepEqual(
    [form.target_humidity.type, form.target_humidity.min, form.target_humidity.max],
    ['number', 30, 70],
    'any target the device takes',
  );

  const send = (values) => humidificationCommand(humidifier, state, values);
  const asOpened = {
    humidification: true,
    auto_humidity: false,
    target_humidity: 45,
    water_hardness: 'soft',
  };
  assert.deepEqual(send(asOpened), {}, 'as it opened');
  assert.deepEqual(send({ ...asOpened, target_humidity: 60, water_hardness: 'hard' }), {
    humt: '0060',
    wath: '0675',
  });
  assert.deepEqual(send({ ...asOpened, auto_humidity: true }), { haut: 'ON' });
  assert.deepEqual(
    send({ ...asOpened, auto_humidity: true, target_humidity: 60 }),
    { humt: '0060', haut: 'ON' },
    'the manual target kept for later, the automatic one in use',
  );
  assert.deepEqual(send({ ...asOpened, target_humidity: 90, water_hardness: 'x' }), {});
});

// The core renders a widget in its reader's language, English as fallback:
// every text the integration writes carries the four Gladys languages.
const LANGUAGES = ['en', 'fr', 'de', 'es'];
function multiLanguageTexts(node) {
  if (Array.isArray(node)) {
    return node.flatMap(multiLanguageTexts);
  }
  if (node && typeof node === 'object') {
    return typeof node.en === 'string' ? [node] : Object.values(node).flatMap(multiLanguageTexts);
  }
  return [];
}

test('every widget text is in English, French, German and Spanish', async () => {
  const link = { ...PURE_INFO, model: describeModel('475'), productState: { fmod: 'FAN' } };
  const contents = [
    buildAirContent(dysonWith(PURE_INFO), { settings: { device: ID } }),
    buildAirContent(dysonWith(link), { settings: { device: ID } }),
    buildAirContent(dysonWith(PURE_INFO), { settings: {} }),
    buildAirContent(dysonWith(PURE_INFO), { settings: { device: 'other' } }),
    controlsOf(PURE_INFO),
    controlsOf(link),
    controlsOf({
      ...PURE_INFO,
      model: describeModel('358'),
      productState: { fpwr: 'ON', oson: 'ON', hume: 'HUMD', nmod: 'ON' },
    }),
    controlsOf({
      ...PURE_INFO,
      model: describeModel('438'),
      productState: { fpwr: 'OFF', oson: 'ON', ancp: 'CUST', osal: '0100', osau: '0123' },
      sleepTimerEndsAt: null,
    }),
    controlsOf({ ...PURE_INFO, status: { transport: 'cloud', degraded: true } }),
    controlsOf({
      ...PURE_INFO,
      model: describeModel('664'),
      productState: { fpwr: 'ON', anct: 'CUST', otal: '0025', otau: '0025' },
    }),
    controlsOf({
      ...PURE_INFO,
      model: describeModel('455'),
      productState: { fmod: 'FAN', ffoc: 'OFF', hmod: 'HEAT', hmax: '2950' },
    }),
    controlsOf({
      ...PURE_INFO,
      model: describeModel('358K'),
      productState: { fpwr: 'ON', hume: 'HUMD', haut: 'ON', wath: '1350', humt: '0040' },
    }),
  ];
  const toasts = [
    await handleWidgetAction(dysonWith(PURE_INFO), {
      actionKey: WIDGET_ACTIONS.REFRESH,
      params: { device: ID },
    }),
    await handleWidgetAction(dysonWith(PURE_INFO), {
      actionKey: WIDGET_ACTIONS.REFRESH,
      params: { device: 'other' },
    }),
    await handleWidgetAction(dysonWith(PURE_INFO), {
      actionKey: WIDGET_ACTIONS.SLEEP_TIMER,
      params: { device: ID },
    }),
  ];
  const texts = multiLanguageTexts([...contents, ...toasts]);
  assert.ok(texts.length > 60, 'the walk finds the texts');
  for (const text of texts) {
    assert.deepEqual(Object.keys(text), LANGUAGES, JSON.stringify(text));
    for (const language of LANGUAGES) {
      assert.ok(text[language].trim().length > 0, JSON.stringify(text));
    }
  }
  for (const content of contents) {
    assert.deepEqual(validateWidgetContent(content), [], 'every language within the bounds');
  }
});
