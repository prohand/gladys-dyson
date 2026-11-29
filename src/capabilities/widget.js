// -----------------------------------------------------------------------------
// Dashboard widgets (manifest `widgets`, Gladys 5.1+). One instance shows ONE
// device, chosen in its settings (`"source": "devices"`):
//
//   dyson_air       the air: live tiles bound to the device features (PM2.5,
//                   PM10, VOC, NO2, temperature, humidity), each coloured by
//                   its pollutant level, a status list (overall air quality
//                   level, connection, filters: they clean the air) and a
//                   "Refresh" button;
//   dyson_controls  the fan, as a remote, every control in one widget: two
//                   tiles (the fan: off, auto or a live speed gauge; the
//                   sleep timer: inactive or a countdown), a drawing of the
//                   product (air lines while it runs), a status list
//                   (temperature, humidity, oscillation, airflow, heating or
//                   humidification, night mode while on, connection last)
//                   and four buttons: on/off; heating or humidification (a
//                   form) or, on the models that only blow, the auto mode;
//                   ventilation (a form: speed, oscillation, airflow, sleep
//                   timer); night mode.
//
// The tiles and the gauge follow the published states. The rest (colours,
// status rows, buttons, form defaults) is cached by the core until
// `ttl_seconds`; the manager nudges the widgets (requestWidgetRefresh) when a
// product state, the connection or a pollutant level changes, and a running
// sleep timer shortens the TTL so the countdown moves every minute.
//
// The control buttons are widget ACTIONS, not device-feature buttons: the core
// refetches the content as soon as an action returns, and the action returns
// once the device answered, so a tap shows its result at once. A form opens
// in the card, pre-filled with the state; on "Send", only the fields that
// differ from the state at that moment are sent, in one STATE-SET: a form sent
// as it opened changes nothing.
// -----------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { createLogger, WIDGET_COLORS } from '@gladysassistant/integration-sdk';
import {
  AIRFLOW,
  FAN_MODES,
  FEATURES,
  OSCILLATION_ANGLES,
  SPEED_MAX,
  SPEED_MIN,
  TARGET_HUMIDITY_MAX,
  TARGET_HUMIDITY_MIN,
  TARGET_TEMPERATURE_MAX,
  TARGET_TEMPERATURE_MIN,
  TILTS,
  commandFor,
  fanModeOf,
  oscillationAngleOf,
  tiltOf,
  waterHardnessOf,
} from '../devices/fan.js';
import { kelvinTenthsToCelsius, readNumber } from '../dyson/protocol.js';
import { SCENE_ACTIONS, SLEEP_TIMER_MAX_MINUTES, sleepTimerCommand } from './scenes.js';

const logger = createLogger({ name: 'widget' });

// Widget keys are stored by the dashboards: never rename one.
export const AIR_WIDGET = 'dyson_air';
export const CONTROLS_WIDGET = 'dyson_controls';
export const WIDGETS = [AIR_WIDGET, CONTROLS_WIDGET];

export const WIDGET_ACTIONS = {
  REFRESH: 'refresh',
  POWER: 'power',
  AUTO: 'auto',
  NIGHT_MODE: 'night_mode',
  VENTILATION: 'ventilation',
  HEATING: 'heating',
  HUMIDIFICATION: 'humidification',
  // The buttons of the controls widget before the forms: a content still
  // cached by an open dashboard may post them.
  SPEED_DOWN: 'speed_down',
  SPEED_UP: 'speed_up',
  OSCILLATION: 'oscillation',
  AIRFLOW: 'airflow',
  SLEEP_TIMER: 'sleep_timer',
};

/** The one field of the former sleep timer form (still handled). */
export const SLEEP_TIMER_FIELD = 'minutes';

/** The fields of the forms behind the buttons. */
export const FORM_FIELDS = {
  SPEED: 'speed',
  OSCILLATION: 'oscillation',
  AIRFLOW: 'airflow',
  SLEEP_TIMER: 'sleep_timer',
  HEATING: 'heating',
  TARGET_TEMPERATURE: 'target_temperature',
  HUMIDIFICATION: 'humidification',
  TILT: 'tilt',
  FOCUS: 'focus',
  AUTO_HUMIDITY: 'auto_humidity',
  TARGET_HUMIDITY: 'target_humidity',
  WATER_HARDNESS: 'water_hardness',
};

// The sleep timer list, in minutes: quarter hours, then hours, up to the
// 9 hours the device takes.
export const SLEEP_TIMER_CHOICES = [15, 30, 45, 60, 90, 120, 180, 240, 300, 360, 420, 480, 540];

// The pictures of the controls widget: one drawing per silhouette (models.js
// `picture`), fan running or off (.github/scripts/device-pictures.mjs). The
// core caches an image one hour by key: bump the version when a drawing
// changes.
const PICTURE_VERSION = 1;
const PICTURES = ['tower', 'hot-cool', 'desk', 'humidifier', 'big-quiet'];
const PICTURE_DIR = new URL('../../assets/devices/', import.meta.url);

/** Image keys served by widgetImage, e.g. `dyson-tower-on-v1`. */
export const PICTURE_KEYS = PICTURES.flatMap((picture) =>
  ['on', 'off'].map((fan) => `dyson-${picture}-${fan}-v${PICTURE_VERSION}`),
);

// The content budget allows 6 tiles; with the status list and the button,
// 8 components. By priority: the pollutants, then the comfort readings. A
// formaldehyde reading that finds no tile goes to the status list.
const MAX_TILES = 6;
const TILES = [
  {
    key: FEATURES.PM25,
    label: { en: 'PM2.5', fr: 'PM2.5', de: 'PM2.5', es: 'PM2.5' },
    icon: 'wind',
  },
  { key: FEATURES.PM10, label: { en: 'PM10', fr: 'PM10', de: 'PM10', es: 'PM10' }, icon: 'wind' },
  { key: FEATURES.VOC, label: { en: 'VOC', fr: 'COV', de: 'VOC', es: 'COV' }, icon: 'cloud' },
  { key: FEATURES.NO2, label: { en: 'NO2', fr: 'NO2', de: 'NO2', es: 'NO2' }, icon: 'cloud' },
  {
    key: FEATURES.TEMPERATURE,
    label: { en: 'Temperature', fr: 'Température', de: 'Temperatur', es: 'Temperatura' },
    icon: 'thermometer',
  },
  {
    key: FEATURES.HUMIDITY,
    label: { en: 'Humidity', fr: 'Humidité', de: 'Luftfeuchtigkeit', es: 'Humedad' },
    icon: 'droplet',
  },
  {
    key: FEATURES.FORMALDEHYDE,
    label: { en: 'Formaldehyde', fr: 'Formaldéhyde', de: 'Formaldehyd', es: 'Formaldehído' },
    icon: 'cloud',
  },
];

const LEVELS = {
  good: {
    value: { en: 'Good', fr: 'Bonne', de: 'Gut', es: 'Buena' },
    color: WIDGET_COLORS.SUCCESS,
  },
  fair: {
    value: { en: 'Fair', fr: 'Moyenne', de: 'Mäßig', es: 'Aceptable' },
    color: WIDGET_COLORS.INFO,
  },
  poor: {
    value: { en: 'Poor', fr: 'Mauvaise', de: 'Schlecht', es: 'Mala' },
    color: WIDGET_COLORS.WARNING,
  },
  very_poor: {
    value: { en: 'Very poor', fr: 'Très mauvaise', de: 'Sehr schlecht', es: 'Muy mala' },
    color: WIDGET_COLORS.DANGER,
  },
};

const TRANSPORTS = {
  local: {
    value: { en: 'Local', fr: 'Locale', de: 'Lokal', es: 'Local' },
    color: WIDGET_COLORS.SUCCESS,
  },
  cloud: {
    value: { en: 'Dyson cloud', fr: 'Cloud Dyson', de: 'Dyson-Cloud', es: 'Nube de Dyson' },
    color: WIDGET_COLORS.INFO,
  },
  unreachable: {
    value: { en: 'Unreachable', fr: 'Injoignable', de: 'Nicht erreichbar', es: 'Inaccesible' },
    color: WIDGET_COLORS.DANGER,
  },
};

const ON = {
  value: { en: 'On', fr: 'Activé', de: 'Ein', es: 'Activado' },
  color: WIDGET_COLORS.PRIMARY,
};
const OFF = {
  value: { en: 'Off', fr: 'Désactivé', de: 'Aus', es: 'Desactivado' },
  color: WIDGET_COLORS.NEUTRAL,
};

const NIGHT_MODE_LABEL = {
  en: 'Night mode',
  fr: 'Mode nuit',
  de: 'Nachtmodus',
  es: 'Modo nocturno',
};
const OSCILLATION_LABEL = {
  en: 'Oscillation',
  fr: 'Oscillation',
  de: 'Oszillation',
  es: 'Oscilación',
};
const TILT_LABEL = { en: 'Tilt', fr: 'Inclinaison', de: 'Neigung', es: 'Inclinación' };
const BREEZE = { en: 'Breeze', fr: 'Brise', de: 'Brise', es: 'Brisa' };
const AIRFLOW_LABEL = { en: 'Airflow', fr: "Flux d'air", de: 'Luftstrom', es: 'Flujo de aire' };
const FRONT = { en: 'Front', fr: 'Avant', de: 'Vorne', es: 'Delante' };
const BACK = { en: 'Back', fr: 'Arrière', de: 'Hinten', es: 'Atrás' };
const FOCUSED = { en: 'Focused', fr: 'Concentré', de: 'Gebündelt', es: 'Concentrado' };
const DIFFUSED = { en: 'Diffused', fr: 'Diffus', de: 'Verteilt', es: 'Difuso' };
const HUMIDIFICATION_LABEL = {
  en: 'Humidification',
  fr: 'Humidification',
  de: 'Befeuchtung',
  es: 'Humidificación',
};
const SLEEP_TIMER_LABEL = {
  en: 'Sleep timer',
  fr: 'Minuterie',
  de: 'Ausschalt-Timer',
  es: 'Temporizador de apagado',
};

const message = (text) => ({
  ttl_seconds: 300,
  components: [{ type: 'text', variant: 'body', text }],
});

const refreshButton = (device) => ({
  type: 'button',
  label: { en: 'Refresh', fr: 'Actualiser', de: 'Aktualisieren', es: 'Actualizar' },
  icon: 'refresh-cw',
  style: 'secondary',
  action: { key: WIDGET_ACTIONS.REFRESH, params: { device } },
});

function isOff(model, state) {
  return model.protocol === 'link'
    ? state.fmod === 'OFF'
    : state.fpwr === 'OFF' || state.fpwr === undefined;
}

function isAuto(model, state) {
  return model.protocol === 'link' ? state.fmod === 'AUTO' : state.auto === 'ON';
}

// The names Gladys gives the entries of the fan mode list.
const MODE_NAMES = {
  [FAN_MODES.LOW]: { en: 'Low', fr: 'Faible', de: 'Niedrig', es: 'Baja' },
  [FAN_MODES.MEDIUM]: { en: 'Medium', fr: 'Moyen', de: 'Mittel', es: 'Media' },
  [FAN_MODES.HIGH]: { en: 'High', fr: 'Fort', de: 'Hoch', es: 'Alta' },
};

/**
 * The first tile: what the fan does. A live gauge while it runs at a manual
 * speed; a word when it is off or in auto, where the speed feature still
 * holds the last manual speed (Dyson keeps it, and 0 is out of its range).
 */
function fanTile(model, state, features) {
  const mode = fanModeOf(model, state);
  const word = (value, icon, color) => ({
    type: 'value',
    label: { en: 'Fan', fr: 'Ventilateur', de: 'Ventilator', es: 'Ventilador' },
    icon,
    value,
    color,
  });
  if (mode === FAN_MODES.OFF) {
    return word(
      { en: 'Off', fr: 'Éteint', de: 'Aus', es: 'Apagado' },
      'power',
      WIDGET_COLORS.NEUTRAL,
    );
  }
  if (mode === FAN_MODES.AUTO) {
    return word('Auto', 'zap', WIDGET_COLORS.PRIMARY);
  }
  if (MODE_NAMES[mode] && features[FEATURES.SPEED]) {
    return {
      type: 'gauge',
      label: { en: 'Fan speed', fr: 'Vitesse', de: 'Geschwindigkeit', es: 'Velocidad' },
      device_feature: features[FEATURES.SPEED],
    };
  }
  return null;
}

/** The same text in the four languages (numbers, units). */
const same = (text) => ({ en: text, fr: text, de: text, es: text });

/** 38 -> "38 min", 65 -> "1 h 05", 120 -> "2 h". */
export function durationText(minutes) {
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${String(rest).padStart(2, '0')}`;
}

/**
 * Minutes left on the sleep timer, null when none runs: from the end the
 * manager computed (a countdown), else from the minutes the device gave.
 */
function sleepTimerLeft(device, now) {
  if (typeof device.sleepTimerEndsAt === 'number') {
    const left = Math.ceil((device.sleepTimerEndsAt - now) / 60000);
    return left > 0 ? left : null;
  }
  if (device.sleepTimerEndsAt === null) {
    return null;
  }
  const minutes = readNumber(device.productState?.sltm);
  return minutes > 0 ? minutes : null;
}

/**
 * Seconds until the countdown shows the next minute, so the core refetches
 * then (it waits 5 s at least). Null without a countdown.
 */
function countdownTtl(device, now) {
  if (typeof device.sleepTimerEndsAt !== 'number' || device.sleepTimerEndsAt <= now) {
    return null;
  }
  const untilNextMinute = (device.sleepTimerEndsAt - now) % 60000 || 60000;
  return Math.max(5, Math.ceil(untilNextMinute / 1000) + 1);
}

/** The second tile: the sleep timer, grey when none runs. */
function sleepTimerTile(left) {
  return {
    type: 'value',
    label: { en: 'Sleep timer', fr: 'Minuterie', de: 'Ausschalt-Timer', es: 'Temporizador' },
    icon: 'clock',
    value:
      left === null
        ? { en: 'Inactive', fr: 'Inactive', de: 'Inaktiv', es: 'Inactivo' }
        : durationText(left),
    color: left === null ? WIDGET_COLORS.NEUTRAL : WIDGET_COLORS.PRIMARY,
  };
}

/** 21.5 -> "21.5 °C" in English, "21,5 °C" in French, German and Spanish. */
function decimal(value, unit) {
  const text = String(value);
  const comma = `${text.replace('.', ',')} ${unit}`;
  return { en: `${text} ${unit}`, fr: comma, de: comma, es: comma };
}

/** The room the device measures: temperature and humidity, one row each. */
function readingItems(readings) {
  const items = [];
  const temperature = readings[FEATURES.TEMPERATURE];
  if (typeof temperature === 'number') {
    items.push({
      label: { en: 'Temperature', fr: 'Température', de: 'Temperatur', es: 'Temperatura' },
      icon: 'thermometer',
      value: decimal(temperature, '°C'),
      color: WIDGET_COLORS.NEUTRAL,
    });
  }
  const humidity = readings[FEATURES.HUMIDITY];
  if (typeof humidity === 'number') {
    items.push({
      label: { en: 'Humidity', fr: 'Humidité', de: 'Luftfeuchtigkeit', es: 'Humedad' },
      icon: 'droplet',
      value: `${humidity} %`,
      color: WIDGET_COLORS.NEUTRAL,
    });
  }
  return items;
}

/**
 * The product drawn in the 16:9 frame: the air lines while the fan runs. An
 * unreachable device is drawn off, it is not known to run.
 */
function pictureOf(model, state, reachable) {
  if (!PICTURES.includes(model.picture)) {
    return null;
  }
  const fan = reachable && !isOff(model, state) ? 'on' : 'off';
  return {
    type: 'image',
    key: `dyson-${model.picture}-${fan}-v${PICTURE_VERSION}`,
    alt: `Dyson ${model.name}`,
    fit: 'contain',
  };
}

/**
 * Raw base64 of a picture key (onWidgetGetImage). Only the keys this
 * integration declares: the key never becomes a free path.
 * @param {string} key
 * @returns {Promise<string>}
 */
export async function widgetImage(key) {
  if (!PICTURE_KEYS.includes(key)) {
    throw new Error(`Unknown widget image: ${key}`);
  }
  const file = key.replace(/^dyson-/, '').replace(/-v\d+$/, '');
  return (await readFile(new URL(`${file}.jpg`, PICTURE_DIR))).toString('base64');
}

/** ON / OFF row, or nothing when the device did not say. */
function switchItem(label, icon, value, onValues, offValues) {
  if (onValues.includes(value)) {
    return [{ label, icon, ...ON }];
  }
  if (offValues.includes(value)) {
    return [{ label, icon, ...OFF }];
  }
  return [];
}

/**
 * The settings of the device: oscillation (and its width) or tilt, airflow or
 * jet focus, heating or humidification, then the night mode while it is on.
 */
function settingItems(model, state) {
  const items = [];
  if (model.oscillation) {
    const oscillation = switchItem(
      OSCILLATION_LABEL,
      'refresh-cw',
      state.oson,
      ['ON', 'OION'],
      ['OFF', 'OIOF'],
    );
    const angle = model.angles ? oscillationAngleOf(state) : null;
    if (oscillation.length > 0 && oscillation[0].color === ON.color && angle !== null) {
      oscillation[0] = {
        ...oscillation[0],
        value: {
          en: `On · ${angle}°`,
          fr: `Activé · ${angle}°`,
          de: `Ein · ${angle}°`,
          es: `Activado · ${angle}°`,
        },
      };
    }
    items.push(...oscillation);
  }
  const tilt = model.tilt ? tiltOf(state) : null;
  if (tilt !== null) {
    items.push({
      label: TILT_LABEL,
      icon: 'chevrons-up',
      value: tilt === 'breeze' ? BREEZE : `${tilt}°`,
      color: tilt === 'breeze' ? WIDGET_COLORS.PRIMARY : WIDGET_COLORS.NEUTRAL,
    });
  }
  if (model.airflow && (state.fdir === 'ON' || state.fdir === 'OFF')) {
    items.push({
      label: AIRFLOW_LABEL,
      icon: 'repeat',
      value: state.fdir === 'ON' ? FRONT : BACK,
      color: WIDGET_COLORS.NEUTRAL,
    });
  }
  // The Hot+Cool Link has no front / back: its airflow is the jet focus.
  if (model.focus && (state.ffoc === 'ON' || state.ffoc === 'OFF')) {
    items.push({
      label: AIRFLOW_LABEL,
      icon: 'repeat',
      value: state.ffoc === 'ON' ? FOCUSED : DIFFUSED,
      color: WIDGET_COLORS.NEUTRAL,
    });
  }
  if (model.heater) {
    const target = kelvinTenthsToCelsius(state.hmax);
    const heating = switchItem(
      { en: 'Heating', fr: 'Chauffage', de: 'Heizung', es: 'Calefacción' },
      'thermometer',
      state.hmod,
      ['HEAT'],
      ['OFF'],
    );
    if (heating.length > 0 && state.hmod === 'HEAT' && target !== null) {
      heating[0] = { ...heating[0], value: decimal(target, '°C') };
    }
    items.push(...heating);
  }
  if (model.humidifier) {
    const humidification = switchItem(
      HUMIDIFICATION_LABEL,
      'droplet',
      state.hume,
      ['HUMD'],
      ['OFF'],
    );
    // While it humidifies: the automatic target, or the one chosen.
    if (humidification.length > 0 && state.hume === 'HUMD') {
      const target = readNumber(state.haut === 'ON' ? state.rect : state.humt);
      let value = target === null ? null : `${target} %`;
      if (state.haut === 'ON') {
        value = value === null ? same('Auto') : same(`Auto · ${value}`);
      }
      if (value !== null) {
        humidification[0] = { ...humidification[0], value };
      }
    }
    items.push(...humidification);
  }
  // Off is the usual: the row only says when the night mode is on.
  if (state.nmod === 'ON') {
    items.push({ label: NIGHT_MODE_LABEL, icon: 'moon', ...ON });
  }
  return items;
}

function connectionItem(status) {
  const transport = TRANSPORTS[status.transport];
  return {
    label: { en: 'Connection', fr: 'Connexion', de: 'Verbindung', es: 'Conexión' },
    icon: 'wifi',
    ...(status.degraded
      ? {
          value: {
            en: `${transport.value.en} (fallback)`,
            fr: `${transport.value.fr} (secours)`,
            de: `${transport.value.de} (Ersatzweg)`,
            es: `${transport.value.es} (respaldo)`,
          },
          color: WIDGET_COLORS.WARNING,
        }
      : transport),
  };
}

function filterItems(model, state) {
  const items = [];
  const percent = (key, label) => {
    const value = readNumber(state[key]);
    if (value !== null) {
      items.push({
        label,
        icon: 'filter',
        value: `${value} %`,
        color: value <= 10 ? WIDGET_COLORS.WARNING : WIDGET_COLORS.NEUTRAL,
      });
    }
  };
  if (model.protocol === 'link') {
    const hours = readNumber(state.filf);
    if (hours !== null) {
      items.push({
        label: { en: 'Filter', fr: 'Filtre', de: 'Filter', es: 'Filtro' },
        icon: 'filter',
        value: `${hours} h`,
        color: hours <= 400 ? WIDGET_COLORS.WARNING : WIDGET_COLORS.NEUTRAL,
      });
    }
  } else {
    percent('hflr', { en: 'HEPA filter', fr: 'Filtre HEPA', de: 'HEPA-Filter', es: 'Filtro HEPA' });
    percent('cflr', {
      en: 'Carbon filter',
      fr: 'Filtre charbon',
      de: 'Aktivkohlefilter',
      es: 'Filtro de carbón',
    });
  }
  return items;
}

/** The device of a widget instance, or the message to show instead. */
function deviceOf(dyson, settings) {
  if (!settings?.device) {
    return {
      content: message({
        en: 'Choose a Dyson device in the widget settings.',
        fr: 'Choisissez un appareil Dyson dans les réglages du widget.',
        de: 'Wähle in den Widget-Einstellungen ein Dyson-Gerät aus.',
        es: 'Elija un dispositivo Dyson en la configuración del widget.',
      }),
    };
  }
  const device = dyson.deviceInfo(settings.device);
  if (!device) {
    return {
      content: message({
        en: 'This Dyson device is not available: is it still in the account?',
        fr: "Cet appareil Dyson n'est pas disponible : est-il toujours dans le compte ?",
        de: 'Dieses Dyson-Gerät ist nicht verfügbar: Ist es noch im Konto?',
        es: 'Este dispositivo Dyson no está disponible: ¿sigue estando en la cuenta?',
      }),
    };
  }
  return { device };
}

/**
 * Content of one "Dyson air quality" instance.
 * @param {object} dyson the manager (deviceInfo)
 * @param {{settings: object}} request
 */
export function buildAirContent(dyson, { settings }) {
  const { device, content } = deviceOf(dyson, settings);
  if (!device) {
    return content;
  }
  const { features, status, level, readings = {}, levels = {} } = device;
  const components = [];

  const tiles = TILES.filter(({ key }) => features[key]).slice(0, MAX_TILES);
  for (const tile of tiles) {
    const tileLevel = LEVELS[levels[tile.key]];
    components.push({
      type: 'value',
      label: tile.label,
      icon: tile.icon,
      device_feature: features[tile.key],
      ...(tileLevel ? { color: tileLevel.color } : {}),
    });
  }

  const items = [];
  if (level) {
    items.push({
      label: {
        en: 'Air quality',
        fr: "Qualité de l'air",
        de: 'Luftqualität',
        es: 'Calidad del aire',
      },
      icon: 'wind',
      ...LEVELS[level],
    });
  }
  const formaldehyde = readings[FEATURES.FORMALDEHYDE];
  if (
    features[FEATURES.FORMALDEHYDE] &&
    !tiles.some(({ key }) => key === FEATURES.FORMALDEHYDE) &&
    typeof formaldehyde === 'number'
  ) {
    items.push({
      label: { en: 'Formaldehyde', fr: 'Formaldéhyde', de: 'Formaldehyd', es: 'Formaldehído' },
      icon: 'cloud',
      value: `${formaldehyde} mg/m³`,
      color: WIDGET_COLORS.NEUTRAL,
    });
  }
  items.push(connectionItem(status));
  // The filters clean the air: their life belongs here, not with the controls.
  if (status.transport !== 'unreachable') {
    items.push(...filterItems(device.model, device.productState));
  }
  components.push({ type: 'status', items: items.slice(0, 10) });
  components.push(refreshButton(settings.device));

  return { ttl_seconds: 120, components };
}

const actionButton = (device, key, label, icon, style, value) => ({
  type: 'button',
  label,
  icon,
  style,
  action: { key, params: value === undefined ? { device } : { device, value } },
});

const powerButton = (model, state, device) =>
  isOff(model, state)
    ? actionButton(
        device,
        WIDGET_ACTIONS.POWER,
        { en: 'Turn on', fr: 'Allumer', de: 'Einschalten', es: 'Encender' },
        'power',
        'primary',
        1,
      )
    : actionButton(
        device,
        WIDGET_ACTIONS.POWER,
        { en: 'Turn off', fr: 'Éteindre', de: 'Ausschalten', es: 'Apagar' },
        'power',
        'secondary',
        0,
      );

/** A switch in one tap: filled while on, a tap sets the other value. */
const toggleButton = (device, key, label, icon, on) =>
  actionButton(device, key, label, icon, on ? 'primary' : 'secondary', on ? 0 : 1);

/** A button opening a form in the card, filled while what it sets is on. */
const formButton = (device, key, label, icon, on, fields) => ({
  type: 'button',
  label,
  icon,
  style: on ? 'primary' : 'secondary',
  action: { key, params: { device }, fields },
});

/** A field pre-filled with the state, or left empty when the state is unknown. */
const withDefault = (field, value) =>
  value === null || value === undefined ? field : { ...field, default: value };

// --- what the forms show, read from the state ---------------------------------

/**
 * The entry of the speed list the device is at: "auto", or its manual speed.
 * None while off: choosing auto or a speed turns the device on, so the one it
 * would restart at must not be pre-selected, or choosing it would send nothing.
 */
function speedChoice(model, state) {
  if (isOff(model, state)) {
    return null;
  }
  if (isAuto(model, state)) {
    return 'auto';
  }
  const speed = readNumber(state.fnsp);
  return speed !== null && speed >= SPEED_MIN && speed <= SPEED_MAX ? String(speed) : null;
}

/**
 * The entry of the oscillation list: "off", a width of the Dyson app, or "on"
 * for a width set elsewhere (the entry that keeps it as is).
 */
function oscillationChoice(model, state) {
  if (state.oson === 'OFF' || state.oson === 'OIOF') {
    return 'off';
  }
  if (state.oson !== 'ON' && state.oson !== 'OION') {
    return null;
  }
  return (model.angles ? oscillationAngleOf(state) : null) ?? 'on';
}

function focusChoice(state) {
  if (state.ffoc === 'ON') {
    return 'focused';
  }
  return state.ffoc === 'OFF' ? 'diffused' : null;
}

function airflowChoice(state) {
  if (state.fdir === 'ON') {
    return 'front';
  }
  return state.fdir === 'OFF' ? 'back' : null;
}

// --- the forms ------------------------------------------------------------------

/**
 * Speed, oscillation (and width) or tilt, airflow or jet focus, and sleep
 * timer: 4 fields at most.
 */
function ventilationFields(model, state, left) {
  const fields = [
    withDefault(
      {
        key: FORM_FIELDS.SPEED,
        type: 'select',
        label: { en: 'Speed', fr: 'Vitesse', de: 'Geschwindigkeit', es: 'Velocidad' },
        options: [
          { value: 'auto', label: same('Auto') },
          ...Array.from({ length: SPEED_MAX - SPEED_MIN + 1 }, (_, index) => {
            const speed = String(SPEED_MIN + index);
            return { value: speed, label: same(speed) };
          }),
        ],
      },
      speedChoice(model, state),
    ),
  ];

  const oscillation = oscillationChoice(model, state);
  if (!model.oscillation) {
    // The Big+Quiet tilts instead.
    if (model.tilt) {
      fields.push(
        withDefault(
          {
            key: FORM_FIELDS.TILT,
            type: 'select',
            display: 'radio',
            label: TILT_LABEL,
            options: TILTS.map((tilt) => ({
              value: tilt,
              label: tilt === 'breeze' ? BREEZE : same(`${tilt}°`),
            })),
          },
          tiltOf(state),
        ),
      );
    }
  } else if (model.angles) {
    fields.push(
      withDefault(
        {
          key: FORM_FIELDS.OSCILLATION,
          type: 'select',
          display: 'radio',
          label: OSCILLATION_LABEL,
          options: [
            { value: 'off', label: { en: 'Off', fr: 'Arrêt', de: 'Aus', es: 'Desactivada' } },
            ...(oscillation === 'on' ? [{ value: 'on', label: ON.value }] : []),
            ...OSCILLATION_ANGLES.map((angle) => ({
              value: String(angle),
              label: same(`${angle}°`),
            })),
          ],
        },
        oscillation,
      ),
    );
  } else {
    fields.push(
      withDefault(
        { key: FORM_FIELDS.OSCILLATION, type: 'boolean', label: OSCILLATION_LABEL },
        oscillation === null ? null : oscillation !== 'off',
      ),
    );
  }

  if (model.airflow) {
    fields.push(
      withDefault(
        {
          key: FORM_FIELDS.AIRFLOW,
          type: 'select',
          display: 'radio',
          label: AIRFLOW_LABEL,
          options: [
            { value: 'front', label: FRONT },
            { value: 'back', label: BACK },
          ],
        },
        airflowChoice(state),
      ),
    );
  }
  if (model.focus) {
    fields.push(
      withDefault(
        {
          key: FORM_FIELDS.FOCUS,
          type: 'select',
          display: 'radio',
          label: AIRFLOW_LABEL,
          options: [
            { value: 'focused', label: FOCUSED },
            { value: 'diffused', label: DIFFUSED },
          ],
        },
        focusChoice(state),
      ),
    );
  }

  // A running timer is the first entry, chosen: sending the form as is keeps
  // it, whatever minute it reached meanwhile.
  const running = left === null ? null : durationText(left);
  fields.push({
    key: FORM_FIELDS.SLEEP_TIMER,
    type: 'select',
    label: SLEEP_TIMER_LABEL,
    options: [
      ...(running === null
        ? []
        : [
            {
              value: 'keep',
              label: {
                en: `Running · ${running}`,
                fr: `En cours · ${running}`,
                de: `Läuft · ${running}`,
                es: `En curso · ${running}`,
              },
            },
          ]),
      { value: 'off', label: { en: 'Off', fr: 'Arrêt', de: 'Aus', es: 'Apagado' } },
      ...SLEEP_TIMER_CHOICES.map((minutes) => ({
        value: String(minutes),
        label: same(durationText(minutes)),
      })),
    ],
    default: running === null ? 'off' : 'keep',
  });
  return fields;
}

const HEATING_LABEL = { en: 'Heating', fr: 'Chauffage', de: 'Heizung', es: 'Calefacción' };
/** Hot+Cool: heating on/off and the target temperature. */
function heatingButton(state, device) {
  const target = kelvinTenthsToCelsius(state.hmax);
  const heating = state.hmod === 'HEAT' ? true : state.hmod === 'OFF' ? false : null;
  return formButton(device, WIDGET_ACTIONS.HEATING, HEATING_LABEL, 'thermometer', heating, [
    withDefault({ key: FORM_FIELDS.HEATING, type: 'boolean', label: HEATING_LABEL }, heating),
    withDefault(
      {
        key: FORM_FIELDS.TARGET_TEMPERATURE,
        type: 'number',
        label: {
          en: 'Target temperature (°C)',
          fr: 'Consigne (°C)',
          de: 'Solltemperatur (°C)',
          es: 'Temperatura objetivo (°C)',
        },
        min: TARGET_TEMPERATURE_MIN,
        max: TARGET_TEMPERATURE_MAX,
      },
      target === null ? null : Math.round(target),
    ),
  ]);
}

const WATER_HARDNESS_OPTIONS = [
  { value: 'soft', label: { en: 'Soft', fr: 'Douce', de: 'Weich', es: 'Blanda' } },
  { value: 'medium', label: { en: 'Medium', fr: 'Moyenne', de: 'Mittel', es: 'Media' } },
  { value: 'hard', label: { en: 'Hard', fr: 'Dure', de: 'Hart', es: 'Dura' } },
];

/**
 * Humidify+Cool: humidification on/off, the automatic humidity, the manual
 * target and the water hardness.
 */
function humidificationButton(state, device) {
  const on = state.hume === 'HUMD' ? true : state.hume === 'OFF' ? false : null;
  const auto = state.haut === 'ON' ? true : state.haut === 'OFF' ? false : null;
  const target = readNumber(state.humt);
  return formButton(device, WIDGET_ACTIONS.HUMIDIFICATION, HUMIDIFICATION_LABEL, 'droplet', on, [
    withDefault(
      { key: FORM_FIELDS.HUMIDIFICATION, type: 'boolean', label: HUMIDIFICATION_LABEL },
      on,
    ),
    withDefault(
      {
        key: FORM_FIELDS.AUTO_HUMIDITY,
        type: 'boolean',
        label: {
          en: 'Auto humidity',
          fr: 'Humidité auto',
          de: 'Automatische Feuchte',
          es: 'Humedad automática',
        },
      },
      auto,
    ),
    withDefault(
      {
        key: FORM_FIELDS.TARGET_HUMIDITY,
        type: 'number',
        label: {
          en: 'Target humidity, manual (%)',
          fr: 'Humidité cible, manuel (%)',
          de: 'Zielfeuchte, manuell (%)',
          es: 'Humedad objetivo, manual (%)',
        },
        min: TARGET_HUMIDITY_MIN,
        max: TARGET_HUMIDITY_MAX,
      },
      target !== null && target >= TARGET_HUMIDITY_MIN && target <= TARGET_HUMIDITY_MAX
        ? target
        : null,
    ),
    withDefault(
      {
        key: FORM_FIELDS.WATER_HARDNESS,
        type: 'select',
        display: 'radio',
        label: {
          en: 'Water hardness',
          fr: "Dureté de l'eau",
          de: 'Wasserhärte',
          es: 'Dureza del agua',
        },
        options: WATER_HARDNESS_OPTIONS,
      },
      waterHardnessOf(state),
    ),
  ]);
}

/**
 * On/off; heating or humidification, or the auto mode on the models that only
 * blow; ventilation; night mode.
 */
function controlButtons(model, state, device, left) {
  let second;
  if (model.heater) {
    second = heatingButton(state, device);
  } else if (model.humidifier) {
    second = humidificationButton(state, device);
  } else {
    second = toggleButton(
      device,
      WIDGET_ACTIONS.AUTO,
      { en: 'Auto mode', fr: 'Mode auto', de: 'Automatikmodus', es: 'Modo automático' },
      'zap',
      // Filled only while running in auto: off, a tap turns it on in auto.
      !isOff(model, state) && isAuto(model, state),
    );
  }
  return [
    powerButton(model, state, device),
    second,
    formButton(
      device,
      WIDGET_ACTIONS.VENTILATION,
      { en: 'Ventilation', fr: 'Ventilation', de: 'Lüftung', es: 'Ventilación' },
      'wind',
      false,
      ventilationFields(model, state, left),
    ),
    toggleButton(device, WIDGET_ACTIONS.NIGHT_MODE, NIGHT_MODE_LABEL, 'moon', state.nmod === 'ON'),
  ];
}

/**
 * Content of one "Dyson controls" instance.
 * @param {object} dyson the manager (deviceInfo)
 * @param {{settings: object}} request
 * @param {object} [options]
 * @param {() => number} [options.now] the clock of the sleep timer countdown
 */
export function buildControlsContent(dyson, { settings }, { now = Date.now } = {}) {
  const { device, content } = deviceOf(dyson, settings);
  if (!device) {
    return content;
  }
  const { model, productState: state, features, status, readings = {} } = device;
  const reachable = status.transport !== 'unreachable';
  const at = now();
  const left = reachable ? sleepTimerLeft(device, at) : null;
  const components = [];

  // The fan and the sleep timer: the air readings belong to the air widget.
  if (reachable) {
    const tile = fanTile(model, state, features);
    if (tile) {
      components.push(tile);
    }
    components.push(sleepTimerTile(left));
  }
  // On by default: the instances saved before the setting existed have none.
  if (settings.picture !== false && settings.picture !== 'false') {
    const picture = pictureOf(model, state, reachable);
    if (picture) {
      components.push(picture);
    }
  }

  const items = [];
  if (reachable) {
    items.push(...readingItems(readings), ...settingItems(model, state));
  }
  items.push(connectionItem(status));
  components.push({ type: 'status', items: items.slice(0, 10) });

  if (reachable) {
    components.push(...controlButtons(model, state, settings.device, left));
  }

  const countdown = left === null ? null : countdownTtl(device, at);
  return { ttl_seconds: countdown === null ? 120 : Math.min(120, countdown), components };
}

// The core drops a nudge that comes less than 10 s after the previous one of
// the same widget, and a dropped nudge leaves the widget stale until its TTL:
// a command answered 3 s after a sensor nudge would show minutes later. The
// nudges are paced here instead: one now, the next ones held and sent once.
export const NUDGE_MIN_INTERVAL_MS = 10500;

/**
 * Paced `requestWidgetRefresh`: never two nudges of a key within the core's
 * limit, and never a nudge lost — one asked during the quiet period is sent
 * at its end.
 * @param {(key: string) => void} request e.g. gladys.requestWidgetRefresh
 * @param {object} [options]
 * @param {object} [options.timers] injectable timers (tests)
 * @param {() => number} [options.now]
 * @returns {{nudge: (key: string) => void, stop: () => void}}
 */
export function createWidgetNudger(request, { timers = globalThis, now = Date.now } = {}) {
  /** key -> { last, timer } */
  const keys = new Map();

  function send(key, entry) {
    entry.last = now();
    entry.timer = null;
    try {
      request(key);
    } catch (err) {
      logger.debug(`Widget ${key} not nudged: ${err.message}`);
    }
  }

  return {
    nudge(key) {
      const entry = keys.get(key) ?? { last: -Infinity, timer: null };
      keys.set(key, entry);
      if (entry.timer) {
        return; // the held nudge will show this change too
      }
      const wait = entry.last + NUDGE_MIN_INTERVAL_MS - now();
      if (wait <= 0) {
        send(key, entry);
        return;
      }
      entry.timer = timers.setTimeout(() => send(key, entry), wait);
    },
    stop() {
      for (const entry of keys.values()) {
        if (entry.timer) {
          timers.clearTimeout(entry.timer);
          entry.timer = null;
        }
      }
    },
  };
}

/** The content builder of each widget key. */
export const WIDGET_CONTENT = {
  [AIR_WIDGET]: buildAirContent,
  [CONTROLS_WIDGET]: buildControlsContent,
};

const UNREACHABLE = {
  en: 'The device is unreachable.',
  fr: "L'appareil est injoignable.",
  de: 'Das Gerät ist nicht erreichbar.',
  es: 'El dispositivo está inaccesible.',
};

// A core older than 5.2 drops the form of a button and runs its action
// without `values`: no minutes were typed, nothing is sent.
const NEEDS_FORM = {
  en: 'This button needs Gladys 5.2 or later. Use the "Set the sleep timer" scene action meanwhile.',
  fr: "Ce bouton demande Gladys 5.2 ou plus. Utilisez l'action de scène « Régler la minuterie » d'ici là.",
  de: 'Diese Schaltfläche erfordert Gladys 5.2 oder neuer. Verwende bis dahin die Szenenaktion „Ausschalt-Timer einstellen“.',
  es: 'Este botón requiere Gladys 5.2 o posterior. Mientras tanto, utilice la acción de escena «Ajustar el temporizador de apagado».',
};

/**
 * The sleep timer form: the minutes go through the set_sleep_timer scene
 * action, the very STATE-SET a scene sends. The device does not answer a
 * timer with a state change at once: the toast says what was set.
 */
async function setSleepTimer(dyson, params, values) {
  const minutes = values?.[SLEEP_TIMER_FIELD];
  if (
    minutes === undefined ||
    minutes === null ||
    minutes === '' ||
    !Number.isFinite(Number(minutes))
  ) {
    return NEEDS_FORM;
  }
  const { sent } = await SCENE_ACTIONS.set_sleep_timer(dyson, { device: params?.device, minutes });
  if (!sent) {
    return UNREACHABLE;
  }
  const set = Math.min(SLEEP_TIMER_MAX_MINUTES, Math.round(Number(minutes)));
  return set > 0
    ? {
        en: `Sleep timer: ${set} min.`,
        fr: `Minuterie : ${set} min.`,
        de: `Ausschalt-Timer: ${set} Min.`,
        es: `Temporizador de apagado: ${set} min.`,
      }
    : {
        en: 'Sleep timer cancelled.',
        fr: 'Minuterie annulée.',
        de: 'Ausschalt-Timer abgebrochen.',
        es: 'Temporizador de apagado cancelado.',
      };
}

// The value a declared 0 / 1 param stands for, whatever its type on the way.
const flag = (params) => (Number(params?.value) === 1 ? 1 : 0);

const speedStep = (step) => (state) => {
  const speed = readNumber(state.fnsp);
  const next = speed === null ? null : speed + step;
  return next === null || next < SPEED_MIN || next > SPEED_MAX ? null : next;
};

/** Action key -> the feature it changes, and its value from the params or the state. */
const ACTION_COMMANDS = {
  [WIDGET_ACTIONS.POWER]: (params) => [FEATURES.POWER, () => flag(params)],
  // Auto turns the device on, like choosing auto or a speed in the form.
  [WIDGET_ACTIONS.AUTO]: (params) => [FEATURES.AUTO, () => flag(params)],
  [WIDGET_ACTIONS.SPEED_DOWN]: () => [FEATURES.SPEED, speedStep(-1)],
  [WIDGET_ACTIONS.SPEED_UP]: () => [FEATURES.SPEED, speedStep(1)],
  [WIDGET_ACTIONS.OSCILLATION]: (params) => [FEATURES.OSCILLATION, () => flag(params)],
  [WIDGET_ACTIONS.NIGHT_MODE]: (params) => [FEATURES.NIGHT_MODE, () => flag(params)],
  [WIDGET_ACTIONS.AIRFLOW]: (params) => [FEATURES.AIRFLOW_DIRECTION, () => flag(params)],
};

/**
 * The STATE-SET of the ventilation form: only the fields that differ from the
 * state at the tap. Choosing a speed or "auto" turns the device on, like the
 * mode list; a width starts the oscillation. The core keeps the values of an
 * open form when the content is refreshed: a field changed meanwhile from the
 * remote or the Dyson app, then sent untouched, puts its former value back.
 */
export function ventilationCommand(model, state, values) {
  const data = {};
  const merge = (key, value) => Object.assign(data, commandFor(model, key, value, state));

  const speed = values[FORM_FIELDS.SPEED];
  if (speed !== undefined && speed !== speedChoice(model, state)) {
    if (speed === 'auto') {
      merge(FEATURES.FAN_MODE, FAN_MODES.AUTO);
    } else if (Number.isInteger(Number(speed))) {
      merge(FEATURES.SPEED, Number(speed));
    }
  }

  const oscillation = model.oscillation ? values[FORM_FIELDS.OSCILLATION] : undefined;
  const shown = oscillationChoice(model, state);
  if (typeof oscillation === 'boolean') {
    if (oscillation !== (shown !== null && shown !== 'off')) {
      merge(FEATURES.OSCILLATION, oscillation ? 1 : 0);
    }
  } else if (oscillation !== undefined && oscillation !== shown) {
    if (oscillation === 'off' || oscillation === 'on') {
      merge(FEATURES.OSCILLATION, oscillation === 'on' ? 1 : 0);
    } else if (model.angles && OSCILLATION_ANGLES.includes(Number(oscillation))) {
      merge(FEATURES.OSCILLATION_ANGLE, Number(oscillation));
    }
  }

  const tilt = values[FORM_FIELDS.TILT];
  if (model.tilt && TILTS.includes(tilt) && tilt !== tiltOf(state)) {
    merge(FEATURES.TILT, tilt);
  }

  const focus = values[FORM_FIELDS.FOCUS];
  if (model.focus && (focus === 'focused' || focus === 'diffused')) {
    if (focus !== focusChoice(state)) {
      merge(FEATURES.FOCUS, focus === 'focused' ? 1 : 0);
    }
  }

  const airflow = values[FORM_FIELDS.AIRFLOW];
  if (model.airflow && (airflow === 'front' || airflow === 'back')) {
    if (airflow !== airflowChoice(state)) {
      merge(FEATURES.AIRFLOW_DIRECTION, airflow === 'back' ? AIRFLOW.REVERSE : AIRFLOW.FORWARD);
    }
  }

  const timer = values[FORM_FIELDS.SLEEP_TIMER];
  if (timer === 'off') {
    if (readNumber(state.sltm) > 0) {
      Object.assign(data, sleepTimerCommand(0));
    }
  } else if (timer !== undefined && timer !== 'keep' && Number(timer) > 0) {
    Object.assign(data, sleepTimerCommand(Number(timer)));
  }
  return data;
}

/** The STATE-SET of the heating form (Hot+Cool). */
export function heatingCommand(model, state, values) {
  const data = {};
  if (!model.heater) {
    return data;
  }
  const merge = (key, value) => Object.assign(data, commandFor(model, key, value, state));
  const heating = values[FORM_FIELDS.HEATING];
  if (typeof heating === 'boolean' && heating !== (state.hmod === 'HEAT')) {
    merge(FEATURES.HEATING, heating ? 1 : 0);
  }
  const raw = values[FORM_FIELDS.TARGET_TEMPERATURE];
  const target = Number(raw);
  const current = kelvinTenthsToCelsius(state.hmax);
  if (
    raw !== undefined &&
    raw !== null &&
    raw !== '' &&
    Number.isFinite(target) &&
    (current === null || Math.round(target) !== Math.round(current))
  ) {
    merge(FEATURES.TARGET_TEMPERATURE, target);
  }
  return data;
}

/**
 * The STATE-SET of the humidification form (Humidify+Cool). A target chosen
 * with the automatic humidity left on is the manual target the device keeps
 * for later; a target chosen while turning the automatic humidity off is the
 * one it aims for now.
 */
export function humidificationCommand(model, state, values) {
  const data = {};
  if (!model.humidifier) {
    return data;
  }
  const merge = (key, value) => Object.assign(data, commandFor(model, key, value, state));
  const humidification = values[FORM_FIELDS.HUMIDIFICATION];
  if (typeof humidification === 'boolean' && humidification !== (state.hume === 'HUMD')) {
    merge(FEATURES.HUMIDIFICATION, humidification ? 1 : 0);
  }
  const target = values[FORM_FIELDS.TARGET_HUMIDITY];
  if (
    target !== undefined &&
    Number(target) >= TARGET_HUMIDITY_MIN &&
    Number(target) <= TARGET_HUMIDITY_MAX &&
    Number(target) !== readNumber(state.humt)
  ) {
    const humt = commandFor(model, FEATURES.TARGET_HUMIDITY, Number(target), state).humt;
    Object.assign(data, { humt });
  }
  const auto = values[FORM_FIELDS.AUTO_HUMIDITY];
  if (typeof auto === 'boolean' && auto !== (state.haut === 'ON')) {
    merge(FEATURES.AUTO_HUMIDITY, auto ? 1 : 0);
  }
  const hardness = values[FORM_FIELDS.WATER_HARDNESS];
  if (hardness !== undefined && hardness !== waterHardnessOf(state)) {
    if (['soft', 'medium', 'hard'].includes(hardness)) {
      merge(FEATURES.WATER_HARDNESS, hardness);
    }
  }
  return data;
}

/** Form action key -> its STATE-SET. */
const FORM_COMMANDS = {
  [WIDGET_ACTIONS.VENTILATION]: ventilationCommand,
  [WIDGET_ACTIONS.HEATING]: heatingCommand,
  [WIDGET_ACTIONS.HUMIDIFICATION]: humidificationCommand,
};

/**
 * A tapped `button` carrying an `action`. `params` are the ones this content
 * declared, never user input; `values` the form of a button declaring
 * `fields`, validated by the core against that declaration. A control
 * resolves no toast when it worked: the refetched content shows the result.
 */
export async function handleWidgetAction(dyson, { actionKey, params, values }) {
  logger.info(`onWidgetAction <- ${actionKey}`);
  if (actionKey === WIDGET_ACTIONS.SLEEP_TIMER) {
    return setSleepTimer(dyson, params, values);
  }
  const form = FORM_COMMANDS[actionKey];
  if (form) {
    const done = await dyson.apply(params?.device, (state, model) =>
      form(model, state, values ?? {}),
    );
    return done ? undefined : UNREACHABLE;
  }
  if (actionKey === WIDGET_ACTIONS.REFRESH) {
    const refreshed = await dyson.refreshDevice(params?.device);
    return refreshed
      ? {
          en: 'Readings requested.',
          fr: 'Relevés demandés.',
          de: 'Messwerte angefordert.',
          es: 'Lecturas solicitadas.',
        }
      : UNREACHABLE;
  }
  const command = ACTION_COMMANDS[actionKey];
  if (!command) {
    throw new Error(`Unknown widget action: ${actionKey}`);
  }
  const [key, valueOf] = command(params);
  const done = await dyson.command(params?.device, key, valueOf);
  return done ? undefined : UNREACHABLE;
}
