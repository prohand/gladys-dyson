import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_TIMEOUT_MS, createDysonManager } from '../src/dyson/manager.js';
import { DysonCloudError } from '../src/dyson/cloud.js';
import { ActionFailure } from '../src/capabilities/actions.js';
import { FEATURES } from '../src/devices/fan.js';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { createFakeMqtt, createFakeTimers, flush } from './helpers/fakeMqtt.js';
import {
  HOT_COOL_LINK,
  PURE_COOL,
  ROBOT,
  createFakeCloud,
  createMemoryStore,
} from './helpers/fakeDyson.js';

const ACCOUNT_CONFIG = { email: 'Me@Example.com', password: 'pw', country: 'FR' };
const LOCAL_CONFIG = { ...ACCOUNT_CONFIG, device_hosts: 'NK6-EU-MHA0000A=192.168.1.42' };

function setup({ store = createMemoryStore(), devices, decide, now = () => 1000 } = {}) {
  const gladys = createFakeGladys();
  const cloud = createFakeCloud({ devices });
  const mqtt = createFakeMqtt(decide);
  const timers = createFakeTimers();
  const manager = createDysonManager({
    gladys,
    store,
    cloudFactory: cloud.factory,
    mqttConnect: mqtt.connect,
    timers,
    now,
    onDeviceChange: () => gladys.requestWidgetRefresh('dyson_air'),
  });
  return { gladys, cloud, mqtt, timers, store, manager };
}

// A button of the Configuration screen that failed: its red message, in
// every language.
async function failure(promise) {
  const err = await promise.then(
    () => assert.fail('the action should have failed'),
    (error) => error,
  );
  assert.ok(err instanceof ActionFailure, `not an ActionFailure: ${err}`);
  return err.message;
}

// Sign in with the e-mailed code, like the user does from the Configuration
// screen, then add every discovered device.
async function signIn(context, config = ACCOUNT_CONFIG) {
  await context.manager.start(config);
  await context.manager.requestCode();
  const message = await context.manager.verifyCode('123456');
  context.gladys.createDiscovered();
  await context.manager.syncLinks();
  return message;
}

test('fresh install: the status asks for the account', async () => {
  const { gladys, manager } = setup();
  await manager.start({});

  assert.equal(gladys.lastStatus().connected, false);
  assert.match(gladys.lastStatus().message.en, /e-mail and password/);
});

test('account filled but not signed in: the status asks for the code', async () => {
  const { gladys, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);

  assert.equal(gladys.lastStatus().connected, false);
  assert.match(gladys.lastStatus().message.fr, /Recevoir un code/);
});

test('sign-in: code requested, validated, token saved, devices discovered', async () => {
  const context = setup({ devices: [PURE_COOL, HOT_COOL_LINK, ROBOT] });
  const { gladys, cloud, store, manager } = context;
  await manager.start(ACCOUNT_CONFIG);

  const sent = await manager.requestCode();
  assert.match(sent.en, /me@example\.com/);
  assert.deepEqual(cloud.calls[0], {
    method: 'requestCode',
    email: 'me@example.com',
    culture: 'fr-FR',
  });

  const signedIn = await manager.verifyCode(' 123456 ');
  assert.match(signedIn.en, /2 Dyson device\(s\)/);
  assert.equal(store.data.token, 'token-1');
  assert.equal(store.data.challengeId, null);
  assert.deepEqual(
    gladys.discovered.map((d) => d.external_id),
    ['ext:dyson:fan:NK6-EU-MHA0000A', 'ext:dyson:fan:AB1-EU-XYZ1234B'],
    'the robot vacuum is not a fan',
  );
  assert.equal(gladys.lastStatus().connected, true);
});

test('a wrong code fails in every language, nothing saved', async () => {
  const { store, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();

  const message = await failure(manager.verifyCode('000000'));

  assert.match(message.en, /refused the code or the password/);
  assert.match(message.fr, /refusé le code ou le mot de passe/);
  assert.match(message.de, /Code oder das Passwort abgelehnt/);
  assert.match(message.es, /rechazado el código o la contraseña/);
  assert.equal(store.data.token, undefined);
});

test('too many attempts say to wait, in every language', async () => {
  const { cloud, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();
  cloud.verifyError = new DysonCloudError('HTTP 429', { status: 429, code: 'rejected' });

  const message = await failure(manager.verifyCode('123456'));

  assert.match(message.en, /too many attempts/);
  assert.match(message.fr, /trop de tentatives/);
  assert.match(message.de, /zu viele Versuche/);
  assert.match(message.es, /demasiados intentos/);
});

test('an answer without a token is not blamed on the password', async () => {
  const { cloud, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();
  cloud.verifyError = new DysonCloudError('Dyson cloud did not return a token');

  const message = await failure(manager.verifyCode('123456'));

  assert.match(message.en, /unexpected answer/);
  assert.doesNotMatch(message.en, /password/);
});

test('a refused password with a space at an edge says so, without showing it', async () => {
  const { manager } = setup();
  await manager.start({ ...ACCOUNT_CONFIG, password: 'secret-pw ' });
  await manager.requestCode();

  const message = await failure(manager.verifyCode('000000'));

  assert.match(message.en, /starts or ends with a space/);
  assert.match(message.fr, /commence ou finit par un espace/);
  assert.match(message.de, /Leerzeichen/);
  assert.match(message.es, /empieza o termina con un espacio/);
  for (const text of Object.values(message)) {
    assert.doesNotMatch(text, /secret-pw/);
  }
});

test('validating without a pending code asks for one first', async () => {
  const { manager } = setup();
  await manager.start(ACCOUNT_CONFIG);

  assert.match((await failure(manager.verifyCode('123456'))).en, /Receive a code/);
});

test('an empty code says where to type it, nothing sent', async () => {
  const { cloud, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();

  const message = await failure(manager.verifyCode('  '));

  assert.match(message.en, /in "Code received by e-mail"/);
  assert.match(message.fr, /dans « Code reçu par e-mail »/);
  assert.match(message.de, /unter „Per E-Mail erhaltener Code“/);
  assert.match(message.es, /en «Código recibido por correo electrónico»/);
  assert.equal(cloud.calls.filter((c) => c.method === 'verifyCode').length, 0);
  assert.equal((await failure(manager.verifyCode(undefined))).en, message.en);
});

test('a Dyson cloud that does not answer the code fails in every language', async () => {
  const { cloud, store, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();
  cloud.verifyError = new DysonCloudError('Dyson cloud unreachable (fetch failed)', {
    code: 'unreachable',
  });

  const message = await failure(manager.verifyCode('123456'));

  assert.match(message.en, /did not answer/);
  assert.match(message.fr, /n'a pas répondu/);
  assert.match(message.de, /nicht geantwortet/);
  assert.match(message.es, /no ha respondido/);
  assert.equal(store.data.challengeId, 'challenge-1', 'the code can be tried again');
});

test('a code Dyson does not send fails in every language, nothing saved', async () => {
  const { cloud, store, manager } = setup();
  await manager.start(ACCOUNT_CONFIG);

  cloud.requestError = new DysonCloudError('HTTP 429', { status: 429, code: 'rejected' });
  assert.match((await failure(manager.requestCode())).fr, /trop de tentatives/);

  cloud.requestError = new DysonCloudError('Dyson account status: UNREGISTERED', {
    code: 'rejected',
  });
  const refused = await failure(manager.requestCode());
  assert.match(refused.en, /refused to send a code/);
  assert.match(refused.fr, /refusé d'envoyer un code/);
  assert.match(refused.de, /abgelehnt, einen Code/);
  assert.match(refused.es, /negado a enviar un código/);

  cloud.requestError = new DysonCloudError('down', { code: 'unreachable' });
  assert.match((await failure(manager.requestCode())).de, /nicht geantwortet/);

  assert.equal(store.data.challengeId, undefined);
});

test('a code asked before the e-mail is saved fails', async () => {
  const { cloud, manager } = setup();
  await manager.start({});

  assert.match((await failure(manager.requestCode())).en, /e-mail and password/);
  assert.equal(cloud.calls.length, 0);
});

test('an expired code is not sent', async () => {
  let clock = 0;
  const { cloud, manager } = setup({ now: () => clock });
  await manager.start(ACCOUNT_CONFIG);
  await manager.requestCode();
  clock = 31 * 60 * 1000;

  assert.match((await failure(manager.verifyCode('123456'))).en, /Receive a code/);
  assert.equal(cloud.calls.filter((c) => c.method === 'verifyCode').length, 0);
});

test('only the devices created in Gladys get a link', async () => {
  const context = setup({ devices: [PURE_COOL, HOT_COOL_LINK] });
  await context.manager.start(ACCOUNT_CONFIG);
  await context.manager.requestCode();
  await context.manager.verifyCode('123456');
  assert.equal(context.mqtt.clients.length, 0, 'nothing created yet');

  context.gladys.devices = [context.gladys.discovered[0]];
  await context.manager.syncLinks();
  assert.equal(context.mqtt.clients.length, 1);

  context.gladys.devices = [];
  await context.manager.syncLinks();
  assert.equal(context.mqtt.clients[0].ended, true, 'deleted device: link closed');
});

test('a typed address is used for the local link', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);

  assert.equal(context.mqtt.clients[0].url, 'mqtt://192.168.1.42:1883');
  assert.deepEqual(context.gladys.transports.at(-1), {
    external_id: 'ext:dyson:fan:NK6-EU-MHA0000A',
    transport: 'local',
  });
});

test('no address: the device goes through the cloud, flagged degraded', async () => {
  const context = setup();
  await signIn(context);

  assert.equal(context.mqtt.clients[0].url, 'wss://iot.example.com/mqtt');
  const entry = context.gladys.transports.at(-1);
  assert.equal(entry.transport, 'cloud');
  assert.equal(entry.degraded, true);
  assert.match(entry.message.fr, /Adresses des appareils/);
});

test('a bare address is used when the account has a single fan', async () => {
  const context = setup({ devices: [PURE_COOL, ROBOT] });
  await signIn(context, { ...ACCOUNT_CONFIG, device_hosts: ' 192.168.1.42 ' });

  assert.equal(context.mqtt.clients[0].url, 'mqtt://192.168.1.42:1883');
  assert.equal(context.gladys.transports.at(-1).transport, 'local');
});

test('a bare address with several fans: cloud, the message names the serial to type', async () => {
  const context = setup({ devices: [PURE_COOL, HOT_COOL_LINK] });
  await signIn(context, { ...ACCOUNT_CONFIG, device_hosts: '192.168.1.42' });

  assert.ok(context.mqtt.clients.every((c) => !c.url.startsWith('mqtt://')));
  const entry = context.gladys.transports.find(
    (t) => t.external_id === 'ext:dyson:fan:NK6-EU-MHA0000A',
  );
  assert.equal(entry.degraded, true);
  assert.match(entry.message.en, /add NK6-EU-MHA0000A=<IP> to the Device addresses setting/);
  assert.match(entry.message.fr, /ajoutez NK6-EU-MHA0000A=<IP> au réglage Adresses des appareils/);
});

test('a bare address typed later moves the single fan to local', async () => {
  const context = setup();
  await signIn(context);

  await context.manager.updateConfig({ ...ACCOUNT_CONFIG, device_hosts: '192.168.1.42' });

  assert.equal(context.gladys.transports.at(-1).transport, 'local');
});

test('an address typed later moves the device to local', async () => {
  const context = setup();
  await signIn(context);
  assert.equal(context.gladys.transports.at(-1).transport, 'cloud');

  await context.manager.updateConfig(LOCAL_CONFIG);

  assert.deepEqual(context.gladys.transports.at(-1), {
    external_id: 'ext:dyson:fan:NK6-EU-MHA0000A',
    transport: 'local',
  });
});

test('device states are published once, and only for known features', async () => {
  const context = setup();
  await signIn(context);
  const client = context.mqtt.clients[0];
  const id = (key) => `ext:dyson:fan:NK6-EU-MHA0000A:${key}`;

  client.receive({ msg: 'CURRENT-STATE', 'product-state': { fpwr: 'ON', fnsp: '0004' } });
  await flush();
  client.receive({ msg: 'STATE-CHANGE', 'product-state': { fnsp: ['0004', '0004'] } });
  client.receive({ msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', data: { pm25: '0007', hcho: '1' } });
  await flush();

  assert.deepEqual(context.gladys.published, [
    { featureExternalId: id(FEATURES.POWER), state: 1 },
    { featureExternalId: id(FEATURES.SPEED), state: 4 },
    { featureExternalId: id(FEATURES.FAN_MODE), state: 2 },
    { featureExternalId: id(FEATURES.PM25), state: 7 },
  ]);
});

test('a refused batch is published again at the next reading, even unchanged', async () => {
  const context = setup();
  await signIn(context);
  const client = context.mqtt.clients[0];
  const power = `ext:dyson:fan:NK6-EU-MHA0000A:${FEATURES.POWER}`;
  const powerStates = () => context.gladys.published.filter((s) => s.featureExternalId === power);

  context.gladys.publishStatesError = new Error('429 Too Many Requests');
  client.receive({ msg: 'CURRENT-STATE', 'product-state': { fpwr: 'ON' } });
  await flush();
  assert.deepEqual(powerStates(), []);

  context.gladys.publishStatesError = null;
  client.receive({ msg: 'STATE-CHANGE', 'product-state': { fpwr: ['ON', 'ON'] } });
  await flush();
  assert.deepEqual(powerStates(), [{ featureExternalId: power, state: 1 }]);
});

test('a reconnection to Gladys sends the unchanged values once more', async () => {
  const context = setup();
  await signIn(context);
  const client = context.mqtt.clients[0];
  const power = `ext:dyson:fan:NK6-EU-MHA0000A:${FEATURES.POWER}`;
  const powerStates = () => context.gladys.published.filter((s) => s.featureExternalId === power);

  client.receive({ msg: 'CURRENT-STATE', 'product-state': { fpwr: 'ON' } });
  await flush();
  await context.manager.start(ACCOUNT_CONFIG);
  assert.equal(context.gladys.forgotten.at(-1), null, 'everything forgotten');
  client.receive({ msg: 'STATE-CHANGE', 'product-state': { fpwr: ['ON', 'ON'] } });
  await flush();
  assert.equal(powerStates().length, 2);
});

test('the oscillation angle goes as a text state, and a chosen angle as a range', async () => {
  const context = setup();
  await signIn(context);
  const client = context.mqtt.clients[0];
  const id = `ext:dyson:fan:NK6-EU-MHA0000A:${FEATURES.OSCILLATION_ANGLE}`;

  client.receive({
    msg: 'CURRENT-STATE',
    'product-state': { oson: 'ON', ancp: 'CUST', osal: '0198', osau: '0243' },
  });
  await flush();
  client.receive({ msg: 'STATE-CHANGE', 'product-state': { osau: ['0243', '0243'] } });
  await flush();
  assert.deepEqual(
    context.gladys.published.filter((s) => s.featureExternalId === id),
    [{ featureExternalId: id, text: '45' }],
    'once',
  );

  const [device] = context.gladys.devices;
  const feature = device.features.find((f) => f.external_id === id);
  await context.manager.setValue(device, feature, '90');
  assert.deepEqual(client.published.at(-1).payload.data, {
    oson: 'ON',
    ancp: 'CUST',
    osal: '0176',
    osau: '0266',
  });
});

test('a Gladys command is sent to the device, in its dialect', async () => {
  const context = setup({ devices: [HOT_COOL_LINK] });
  await signIn(context);
  const [device] = context.gladys.devices;
  const feature = device.features.find((f) => f.external_id.endsWith(':auto'));

  await context.manager.setValue(device, feature, 1);

  const last = context.mqtt.clients[0].published.at(-1);
  assert.equal(last.topic, '455/AB1-EU-XYZ1234B/command');
  assert.deepEqual(last.payload.data, { fmod: 'AUTO' });
});

test('a command for an unknown device fails', async () => {
  const { manager } = setup();
  await manager.start(ACCOUNT_CONFIG);

  await assert.rejects(
    manager.setValue({ external_id: 'ext:dyson:fan:NOPE' }, { external_id: 'x' }, 1),
    /Unknown Dyson device/,
  );
});

test('a refused token signs out and says the session expired', async () => {
  const store = createMemoryStore({ email: 'me@example.com', token: 'old', devices: [PURE_COOL] });
  const context = setup({ store });
  context.cloud.tokenValid = false;

  await context.manager.start(ACCOUNT_CONFIG);

  assert.equal(store.data.token, null);
  assert.equal(context.gladys.lastStatus().connected, false);
  assert.match(context.gladys.lastStatus().message.en, /expired/);
});

test('the cloud down at startup: the cached device list is kept', async () => {
  const store = createMemoryStore({
    email: 'me@example.com',
    token: 'tok',
    devices: [PURE_COOL],
  });
  const context = setup({ store });
  context.cloud.unreachable = true;
  context.gladys.devices = [{ external_id: 'ext:dyson:fan:NK6-EU-MHA0000A', features: [] }];

  await context.manager.start(LOCAL_CONFIG);

  assert.equal(context.mqtt.clients[0].url, 'mqtt://192.168.1.42:1883');
  assert.equal(context.gladys.lastStatus().connected, true);
});

test('another e-mail signs out of the previous account', async () => {
  const context = setup();
  await signIn(context);
  assert.equal(context.store.data.token, 'token-1');

  await context.manager.updateConfig({ ...ACCOUNT_CONFIG, email: 'other@example.com' });

  assert.equal(context.store.data.token, undefined);
  assert.equal(context.mqtt.clients[0].ended, true);
});

test('turning the local preference off moves the links to the cloud', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);
  assert.equal(context.gladys.transports.at(-1).transport, 'local');

  await context.manager.updateConfig({ ...LOCAL_CONFIG, GLADYS_PREFER_LOCAL: false });

  assert.equal(context.gladys.transports.at(-1).transport, 'cloud');
  assert.deepEqual(context.manager.transportEntries(), [
    { external_id: 'ext:dyson:fan:NK6-EU-MHA0000A', transport: 'cloud' },
  ]);
});

test('a new country uses a new API client', async () => {
  const context = setup();
  await context.manager.start(ACCOUNT_CONFIG);
  await context.manager.updateConfig({ ...ACCOUNT_CONFIG, country: 'cn' });

  assert.deepEqual(context.cloud.countries, ['FR', 'CN']);
});

test('test the connection: one line per device', async () => {
  const context = setup({ devices: [PURE_COOL, HOT_COOL_LINK] });
  await context.manager.start(LOCAL_CONFIG);
  await context.manager.requestCode();
  await context.manager.verifyCode('123456');
  context.gladys.devices = [context.gladys.discovered[0]];
  await context.manager.syncLinks();

  const message = await context.manager.testConnection();

  assert.equal(message.en, 'Bedroom: local · Pure Hot+Cool Link: not added in Gladys');
  assert.equal(message.fr, 'Bedroom : local · Pure Hot+Cool Link : pas ajouté dans Gladys');
  assert.equal(message.de, 'Bedroom: lokal · Pure Hot+Cool Link: nicht in Gladys hinzugefügt');
  assert.equal(message.es, 'Bedroom: local · Pure Hot+Cool Link: no añadido en Gladys');
});

test('test the connection, not signed in: a failure that says how to sign in', async () => {
  const { manager } = setup();
  await manager.start(ACCOUNT_CONFIG);

  const message = await failure(manager.testConnection());

  assert.equal(
    message.fr,
    'Pas encore connecté : utilisez « Recevoir un code », puis « Valider le code ».',
  );
});

test('test the connection: one device that does not answer makes it a failure', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);
  context.mqtt.clients[0].drop();
  await flush();

  const message = await failure(context.manager.testConnection());

  assert.match(message.en, /^Bedroom: unreachable/);
  assert.match(message.fr, /^Bedroom : injoignable/);
});

test('test the connection: an account with no supported device is a failure', async () => {
  const context = setup({ devices: [ROBOT] });
  await signIn(context);

  assert.match((await failure(context.manager.testConnection())).en, /no supported Dyson/);
});

test('sign out: links closed, saved data deleted', async () => {
  const context = setup();
  await signIn(context);

  const message = await context.manager.forgetAccount();

  assert.match(message.fr, /Déconnecté/);
  assert.equal(context.store.cleared, true);
  assert.equal(
    context.mqtt.clients.every((c) => c.ended),
    true,
  );
  assert.equal(context.gladys.lastStatus().connected, false);
});

test('every start publishes the device list: the Discover tab sees a new version', async () => {
  const store = createMemoryStore({ email: 'me@example.com', token: 'tok', devices: [] });
  const context = setup({ store, devices: [PURE_COOL] });

  await context.manager.start(ACCOUNT_CONFIG);

  assert.deepEqual(
    context.gladys.discovered.map((d) => d.external_id),
    ['ext:dyson:fan:NK6-EU-MHA0000A'],
  );
  assert.ok(
    context.gladys.discovered[0].features.some((f) => f.external_id.endsWith(':fan-mode')),
    'with the features of this version',
  );
});

test('a fresh install publishes no empty device list at start', async () => {
  const { gladys, manager } = setup();
  gladys.discovered = null;
  await manager.start({});

  assert.equal(gladys.discovered, null, 'nothing published');
});

test('scan publishes the devices of the account', async () => {
  const store = createMemoryStore({ email: 'me@example.com', token: 'tok', devices: [] });
  const context = setup({ store, devices: [PURE_COOL] });

  await context.manager.scan();

  assert.equal(context.gladys.discovered.length, 1);
  assert.equal(context.gladys.discovered[0].name, 'Bedroom');
});

test('scene actions and the widget see the created device, its state and level', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);
  const client = context.mqtt.clients[0];
  const id = 'ext:dyson:fan:NK6-EU-MHA0000A';

  client.receive({ msg: 'CURRENT-STATE', 'product-state': { fpwr: 'ON', oson: 'OIOF' } });
  client.receive({ msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', data: { pm25: '0040' } });
  await flush();

  const info = context.manager.deviceInfo(id);
  assert.equal(info.serial, 'NK6-EU-MHA0000A');
  assert.equal(info.status.transport, 'local');
  assert.equal(info.level, 'fair');
  assert.deepEqual(info.productState, { fpwr: 'ON', oson: 'OIOF' });
  assert.equal(info.features[FEATURES.PM25], `${id}:${FEATURES.PM25}`);
  assert.equal(info.features[FEATURES.FORMALDEHYDE], undefined);
  assert.equal(context.manager.deviceInfo('ext:dyson:fan:OTHER'), null);
  assert.ok(context.gladys.widgetRefreshes.length > 0, 'the widget was nudged');
});

test('a scene order reaches the device; an unreachable one says so', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);
  const id = 'ext:dyson:fan:NK6-EU-MHA0000A';

  assert.deepEqual(await context.manager.sendToDevice(id, { sltm: '0030' }), {
    sent: true,
    transport: 'local',
  });
  assert.deepEqual(context.mqtt.clients[0].published.at(-1).payload.data, { sltm: '0030' });
  assert.equal(await context.manager.refreshDevice(id), true);

  context.mqtt.clients[0].drop();
  assert.deepEqual(await context.manager.sendToDevice(id, { sltm: '0030' }), {
    sent: false,
    transport: 'unreachable',
  });
  assert.equal(await context.manager.refreshDevice(id), false);
  assert.deepEqual(await context.manager.sendToDevice('nope', {}), {
    sent: false,
    transport: 'unknown',
  });
});

test('a lost connection fires the connection_changed trigger', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);

  context.mqtt.clients[0].drop();
  await flush();

  assert.deepEqual(context.gladys.sceneEvents, [
    {
      key: 'connection_changed',
      data: {
        device: 'ext:dyson:fan:NK6-EU-MHA0000A',
        transport: 'unreachable',
        previous_transport: 'local',
        degraded: false,
      },
    },
  ]);
});

test('a widget command waits for the device answer, from the state known at the tap', async () => {
  const context = setup();
  await signIn(context, LOCAL_CONFIG);
  const id = 'ext:dyson:fan:NK6-EU-MHA0000A';
  const [client] = context.mqtt.clients;
  client.receive({
    msg: 'CURRENT-STATE',
    'product-state': { fpwr: 'ON', auto: 'OFF', fnsp: '0004', oson: 'OION' },
  });
  await flush();

  let done = false;
  const pending = context.manager
    .command(id, FEATURES.SPEED, (state) => Number(state.fnsp) + 1)
    .then((result) => {
      done = result;
    });
  await flush();
  assert.deepEqual(client.published.at(-1).payload.data, {
    fpwr: 'ON',
    auto: 'OFF',
    fnsp: '0005',
  });
  assert.equal(done, false, 'still waiting for the device');

  client.receive({ msg: 'STATE-CHANGE', 'product-state': { fnsp: ['0004', '0005'] } });
  await pending;
  assert.equal(done, true);

  // A device that does not answer: the wait ends after a few seconds.
  const silent = context.manager.command(id, FEATURES.OSCILLATION, () => 0);
  await flush();
  assert.deepEqual(client.published.at(-1).payload.data, { oson: 'OIOF' }, 'its dialect');
  context.timers.runTimeouts(ANSWER_TIMEOUT_MS);
  assert.equal(await silent, true);

  const before = client.published.length;
  assert.equal(await context.manager.command(id, FEATURES.SPEED, () => null), true);
  assert.equal(client.published.length, before, 'nothing to change: nothing sent');

  client.drop();
  assert.equal(await context.manager.command(id, FEATURES.POWER, () => 1), false);
  assert.equal(await context.manager.command('nope', FEATURES.POWER, () => 1), false);
});

test('a widget form: one order, the sleep timer asked back, its end kept for the countdown', async () => {
  let clock = 1000;
  const context = setup({ now: () => clock });
  await signIn(context, LOCAL_CONFIG);
  const id = 'ext:dyson:fan:NK6-EU-MHA0000A';
  const [client] = context.mqtt.clients;
  client.receive({ msg: 'CURRENT-STATE', 'product-state': { fpwr: 'ON', sltm: '0030' } });
  await flush();
  assert.equal(context.manager.deviceInfo(id).sleepTimerEndsAt, 1000 + 30 * 60000);

  clock = 5000;
  const pending = context.manager.apply(id, (state, model) => {
    assert.equal(state.sltm, '0030', 'the state known at the tap');
    assert.equal(model.productType, '438');
    return { oson: 'ON', sltm: '0045' };
  });
  await flush();
  const [order, ask] = client.published.slice(-2).map((entry) => entry.payload);
  assert.deepEqual(order.data, { oson: 'ON', sltm: '0045' }, 'one STATE-SET');
  assert.equal(ask.msg, 'REQUEST-CURRENT-STATE', 'a timer alone may not be answered');
  client.receive({ msg: 'STATE-CHANGE', 'product-state': { sltm: ['0030', '0045'] } });
  assert.equal(await pending, true);
  assert.equal(context.manager.deviceInfo(id).sleepTimerEndsAt, 5000 + 45 * 60000);

  client.receive({ msg: 'STATE-CHANGE', 'product-state': { sltm: ['0045', 'OFF'] } });
  await flush();
  assert.equal(context.manager.deviceInfo(id).sleepTimerEndsAt, null, 'cancelled');

  const before = client.published.length;
  assert.equal(await context.manager.apply(id, () => ({})), true);
  assert.equal(await context.manager.apply(id, () => null), true);
  assert.equal(client.published.length, before, 'nothing changed: nothing sent');
  client.drop();
  assert.equal(await context.manager.apply(id, () => ({ oson: 'ON' })), false);
});

// A TP09 (Purifier Cool Formaldehyde) reports as 438E, like the TP07 without
// the sensor: its first reading adds the feature.
const PURIFIER_COOL_E = { ...PURE_COOL, productType: '438E' };
const formaldehydeId = `ext:dyson:fan:NK6-EU-MHA0000A:${FEATURES.FORMALDEHYDE}`;
const hasFormaldehyde = (device) => device.features.some((f) => f.external_id === formaldehydeId);

test('a 438E sending formaldehyde readings gets the feature, kept across restarts', async () => {
  const context = setup({ devices: [PURIFIER_COOL_E] });
  await signIn(context);
  assert.equal(hasFormaldehyde(context.gladys.discovered[0]), false);
  const client = context.mqtt.clients[0];

  client.receive({ msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', data: { hchr: '0005' } });
  await flush();
  assert.equal(hasFormaldehyde(context.gladys.discovered[0]), true, 'offered for "Update"');
  assert.deepEqual(context.store.data.formaldehyde, ['NK6-EU-MHA0000A']);
  assert.deepEqual(
    context.gladys.published.filter((s) => s.featureExternalId === formaldehydeId),
    [],
    'not on the Gladys device until updated',
  );

  // The user clicks "Update" in the Discover tab.
  context.gladys.createDiscovered();
  client.receive({ msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', data: { hchr: '0007' } });
  await flush();
  assert.deepEqual(
    context.gladys.published.filter((s) => s.featureExternalId === formaldehydeId),
    [{ featureExternalId: formaldehydeId, state: 0.007 }],
  );

  const restarted = setup({ store: context.store, devices: [PURIFIER_COOL_E] });
  await restarted.manager.start(ACCOUNT_CONFIG);
  assert.equal(hasFormaldehyde(restarted.gladys.discovered[0]), true);
});

const PC1 = { ...PURE_COOL, productType: '438M' };
const temperatureId = `ext:dyson:fan:NK6-EU-MHA0000A:${FEATURES.TEMPERATURE}`;
const hasTemperature = (device) => device.features.some((f) => f.external_id === temperatureId);

test('a PC1 gets temperature and humidity at its first reading, kept across restarts', async () => {
  const context = setup({ devices: [PC1] });
  await signIn(context);
  assert.equal(hasTemperature(context.gladys.discovered[0]), false, 'not announced');
  const client = context.mqtt.clients[0];

  client.receive({ msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', data: { p25r: '0004', tact: 'OFF' } });
  await flush();
  assert.equal(hasTemperature(context.gladys.discovered[0]), false, 'no reading yet');

  client.receive({
    msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA',
    data: { tact: '2950', hact: '0045' },
  });
  await flush();
  assert.equal(hasTemperature(context.gladys.discovered[0]), true, 'offered for "Update"');
  assert.deepEqual(context.store.data.climateSensors, ['NK6-EU-MHA0000A']);

  const restarted = setup({ store: context.store, devices: [PC1] });
  await restarted.manager.start(ACCOUNT_CONFIG);
  assert.equal(hasTemperature(restarted.gladys.discovered[0]), true);
});

test('a PC1 created with temperature and humidity keeps them on "Update"', async () => {
  const context = setup({ devices: [PC1] });
  await signIn(context);
  // Created by a version that took the 438M for a 438.
  context.gladys.devices[0].features.push({ external_id: temperatureId });
  await context.manager.scan();
  assert.equal(hasTemperature(context.gladys.discovered[0]), true);
  assert.equal(context.store.data.climateSensors, undefined, 'nothing learned: just kept');
});

test('a 438E without formaldehyde readings keeps its features', async () => {
  const context = setup({ devices: [PURIFIER_COOL_E] });
  await signIn(context);
  const saves = context.store.saves;
  context.mqtt.clients[0].receive({
    msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA',
    data: { p25r: '0004', hchr: 'NONE' },
  });
  await flush();

  assert.equal(hasFormaldehyde(context.gladys.discovered[0]), false);
  assert.equal(context.store.saves, saves);
});
