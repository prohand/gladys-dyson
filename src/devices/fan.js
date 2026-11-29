// -----------------------------------------------------------------------------
// Device type: DYSON FAN / PURIFIER (every supported product).
//
// One Gladys device per Dyson product, keyed on its serial number. The
// features depend on the model (src/dyson/models.js): a heater gets the
// heating switch and target temperature, a humidifier the humidification
// switch, the 2018+ models the particulate / NO2 / VOC sensors.
//
// The fan controls use the Gladys FAN types where Gladys has a list for them,
// like the Matter fans: the mode list (off / low / medium / high / auto) and
// the airflow direction. Oscillation and night mode stay on/off switches: the
// fan rock / wind settings render as two-entry lists, clumsier than a toggle.
// The oscillation angle (45° / 90° / 180° / 350°, like the Dyson app) is a
// `text` / `select` list, the only Gladys list with labels of our own; so are
// the Big+Quiet tilt, the humidity target (no Gladys type for a humidity
// setpoint) and the water hardness. Their labels follow the feature names'
// language.
//
// Controls have `has_feedback: true`: a command only SENDS the change, and the
// STATE-CHANGE the device answers with is what Gladys displays. A command the
// device refused never shows as done.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as CATEGORIES,
  DEVICE_FEATURE_TYPES as TYPES,
  DEVICE_FEATURE_UNITS as UNITS,
} from '@gladysassistant/integration-sdk';
import {
  celsiusToKelvinTenths,
  kelvinTenthsToCelsius,
  pad4,
  readNumber,
} from '../dyson/protocol.js';

// "fan" + serial: the external id of a device, forever (see CLAUDE.md).
export const DEVICE_TYPE = 'fan';

// Feature keys are part of the external ids: never rename one.
export const FEATURES = {
  POWER: 'power',
  SPEED: 'speed',
  AUTO: 'auto',
  OSCILLATION: 'oscillation',
  NIGHT_MODE: 'night-mode',
  HEATING: 'heating',
  TARGET_TEMPERATURE: 'target-temperature',
  HUMIDIFICATION: 'humidification',
  TEMPERATURE: 'temperature',
  HUMIDITY: 'humidity',
  PM25: 'pm25',
  PM10: 'pm10',
  VOC: 'voc',
  NO2: 'no2',
  FORMALDEHYDE: 'formaldehyde',
  HEPA_FILTER: 'hepa-filter',
  CARBON_FILTER: 'carbon-filter',
  FILTER: 'filter',
  FAN_MODE: 'fan-mode',
  AIRFLOW_DIRECTION: 'airflow-direction',
  OSCILLATION_ANGLE: 'oscillation-angle',
  TILT: 'tilt',
  FOCUS: 'focus',
  AUTO_HUMIDITY: 'auto-humidity',
  TARGET_HUMIDITY: 'target-humidity',
  WATER_HARDNESS: 'water-hardness',
};

export const SPEED_MIN = 1;
export const SPEED_MAX = 10;
export const TARGET_TEMPERATURE_MIN = 1;
export const TARGET_TEMPERATURE_MAX = 37;

// Gladys FAN_MODE values (server/utils/constants.js), the Matter fan modes.
export const FAN_MODES = { OFF: 0, LOW: 1, MEDIUM: 2, HIGH: 3, AUTO: 4 };
// The speed each mode of the list sets, and the speeds each mode shows.
const MODE_SPEEDS = { [FAN_MODES.LOW]: 1, [FAN_MODES.MEDIUM]: 5, [FAN_MODES.HIGH]: 10 };
const LOW_MAX_SPEED = 3;
const MEDIUM_MAX_SPEED = 6;

// Gladys FAN_AIRFLOW_DIRECTION values: forward is the Dyson front airflow.
export const AIRFLOW = { FORWARD: 0, REVERSE: 1 };

// The oscillation widths of the Dyson app, in degrees. The option values are
// stored by Gladys and the scenes: never change one. The labels are one string
// for every language, hence no "off" entry: the oscillation switch does that.
export const OSCILLATION_ANGLES = [45, 90, 180, 350];
// The device takes angles from 5 to 355 (180 is straight ahead).
const ANGLE_MIN = 5;
const ANGLE_MAX = 355;

// The Big+Quiet tilt: three angles, or the breeze (`0359` on both bounds).
// Option values are stored by Gladys and the scenes: never change one.
export const TILTS = ['0', '25', '50', 'breeze'];
const TILT_BREEZE = '0359';

// The humidity targets the device takes, every percent from 30 to 70: a
// target set elsewhere is always an entry of the list. The water hardness is
// stored by the device as the interval of its deep clean cycle.
export const TARGET_HUMIDITY_MIN = 30;
export const TARGET_HUMIDITY_MAX = 70;
export const TARGET_HUMIDITIES = Array.from(
  { length: TARGET_HUMIDITY_MAX - TARGET_HUMIDITY_MIN + 1 },
  (_, index) => TARGET_HUMIDITY_MIN + index,
);
export const WATER_HARDNESS = { soft: '2025', medium: '1350', hard: '0675' };

/** The languages the feature names are written in. */
export const FEATURE_NAME_LANGUAGES = ['en', 'fr', 'de', 'es'];

// Feature names are { en, fr, de, es }: a Gladys feature has ONE name, picked
// from the language of the account country when the device is built (see
// buildDevice). Gladys keeps the name a device already has on "Update".
const control = (name, category, type, min, max, extra = {}) => ({
  name,
  category,
  type,
  min,
  max,
  read_only: false,
  has_feedback: true,
  keep_history: true,
  ...extra,
});

const sensor = (name, category, type, unit, min, max) => ({
  name,
  category,
  type,
  ...(unit ? { unit } : {}),
  min,
  max,
  read_only: true,
  has_feedback: false,
  keep_history: true,
});

const binary = (name) => control(name, CATEGORIES.SWITCH, TYPES.SWITCH.BINARY, 0, 1);

// Every feature declares min/max: Gladys stores them NOT NULL.
const DEFINITIONS = {
  [FEATURES.POWER]: () => binary({ en: 'Power', fr: 'Marche', de: 'Ein/Aus', es: 'Encendido' }),
  [FEATURES.SPEED]: () =>
    control(
      { en: 'Fan speed', fr: 'Vitesse', de: 'Geschwindigkeit', es: 'Velocidad' },
      CATEGORIES.FAN,
      TYPES.FAN.SPEED,
      SPEED_MIN,
      SPEED_MAX,
      { step: 1 },
    ),
  [FEATURES.AUTO]: () =>
    binary({ en: 'Auto mode', fr: 'Mode auto', de: 'Automatikmodus', es: 'Modo automático' }),
  [FEATURES.FAN_MODE]: () =>
    control(
      { en: 'Mode', fr: 'Mode', de: 'Modus', es: 'Modo' },
      CATEGORIES.FAN,
      TYPES.FAN.MODE,
      FAN_MODES.OFF,
      FAN_MODES.AUTO,
    ),
  [FEATURES.OSCILLATION]: () =>
    binary({ en: 'Oscillation', fr: 'Oscillation', de: 'Oszillation', es: 'Oscilación' }),
  [FEATURES.NIGHT_MODE]: () =>
    binary({ en: 'Night mode', fr: 'Mode nuit', de: 'Nachtmodus', es: 'Modo nocturno' }),
  // A text state has no history in Gladys.
  [FEATURES.OSCILLATION_ANGLE]: () =>
    control(
      {
        en: 'Oscillation angle',
        fr: "Angle d'oscillation",
        de: 'Oszillationswinkel',
        es: 'Ángulo de oscilación',
      },
      CATEGORIES.TEXT,
      TYPES.TEXT.SELECT,
      0,
      350,
      {
        keep_history: false,
        supported_options: OSCILLATION_ANGLES.map((angle) => ({
          value: String(angle),
          label: `${angle}°`,
        })),
      },
    ),
  // A text state has no history in Gladys.
  [FEATURES.TILT]: () =>
    control(
      { en: 'Tilt', fr: 'Inclinaison', de: 'Neigung', es: 'Inclinación' },
      CATEGORIES.TEXT,
      TYPES.TEXT.SELECT,
      0,
      50,
      {
        keep_history: false,
        supported_options: TILTS.map((tilt) => ({
          value: tilt,
          label:
            tilt === 'breeze'
              ? { en: 'Breeze', fr: 'Brise', de: 'Brise', es: 'Brisa' }
              : `${tilt}°`,
        })),
      },
    ),
  // On: the focused jet; off: the diffused one.
  [FEATURES.FOCUS]: () =>
    binary({ en: 'Focus mode', fr: 'Mode focus', de: 'Fokusmodus', es: 'Modo enfoque' }),
  [FEATURES.AUTO_HUMIDITY]: () =>
    binary({
      en: 'Auto humidity',
      fr: 'Humidité auto',
      de: 'Automatische Feuchte',
      es: 'Humedad automática',
    }),
  [FEATURES.TARGET_HUMIDITY]: () =>
    control(
      { en: 'Target humidity', fr: 'Humidité cible', de: 'Zielfeuchte', es: 'Humedad objetivo' },
      CATEGORIES.TEXT,
      TYPES.TEXT.SELECT,
      TARGET_HUMIDITY_MIN,
      TARGET_HUMIDITY_MAX,
      {
        keep_history: false,
        supported_options: TARGET_HUMIDITIES.map((humidity) => ({
          value: String(humidity),
          label: `${humidity} %`,
        })),
      },
    ),
  [FEATURES.WATER_HARDNESS]: () =>
    control(
      { en: 'Water hardness', fr: "Dureté de l'eau", de: 'Wasserhärte', es: 'Dureza del agua' },
      CATEGORIES.TEXT,
      TYPES.TEXT.SELECT,
      0,
      2,
      {
        keep_history: false,
        supported_options: [
          { value: 'soft', label: { en: 'Soft', fr: 'Douce', de: 'Weich', es: 'Blanda' } },
          { value: 'medium', label: { en: 'Medium', fr: 'Moyenne', de: 'Mittel', es: 'Media' } },
          { value: 'hard', label: { en: 'Hard', fr: 'Dure', de: 'Hart', es: 'Dura' } },
        ],
      },
    ),
  [FEATURES.AIRFLOW_DIRECTION]: () =>
    control(
      {
        en: 'Airflow direction',
        fr: "Sens du flux d'air",
        de: 'Luftstromrichtung',
        es: 'Dirección del flujo de aire',
      },
      CATEGORIES.FAN,
      TYPES.FAN.AIRFLOW_DIRECTION,
      AIRFLOW.FORWARD,
      AIRFLOW.REVERSE,
    ),
  [FEATURES.HEATING]: () =>
    binary({ en: 'Heating', fr: 'Chauffage', de: 'Heizung', es: 'Calefacción' }),
  [FEATURES.TARGET_TEMPERATURE]: () =>
    control(
      {
        en: 'Target temperature',
        fr: 'Température de consigne',
        de: 'Solltemperatur',
        es: 'Temperatura objetivo',
      },
      CATEGORIES.THERMOSTAT,
      TYPES.THERMOSTAT.TARGET_TEMPERATURE,
      TARGET_TEMPERATURE_MIN,
      TARGET_TEMPERATURE_MAX,
      { unit: UNITS.CELSIUS, step: 1 },
    ),
  [FEATURES.HUMIDIFICATION]: () =>
    binary({ en: 'Humidification', fr: 'Humidification', de: 'Befeuchtung', es: 'Humidificación' }),
  [FEATURES.TEMPERATURE]: () =>
    sensor(
      { en: 'Temperature', fr: 'Température', de: 'Temperatur', es: 'Temperatura' },
      CATEGORIES.TEMPERATURE_SENSOR,
      TYPES.SENSOR.DECIMAL,
      UNITS.CELSIUS,
      -20,
      60,
    ),
  // Humidity and particles are "decimal" even if Dyson sends whole numbers:
  // Gladys only knows that type for these categories, an "integer" one gets
  // no label nor icon (empty chip in the Discover tab, empty icon on the
  // dashboard).
  [FEATURES.HUMIDITY]: () =>
    sensor(
      { en: 'Humidity', fr: 'Humidité', de: 'Luftfeuchtigkeit', es: 'Humedad' },
      CATEGORIES.HUMIDITY_SENSOR,
      TYPES.SENSOR.DECIMAL,
      UNITS.PERCENT,
      0,
      100,
    ),
  [FEATURES.PM25]: () =>
    sensor(
      { en: 'PM2.5', fr: 'PM2.5', de: 'PM2.5', es: 'PM2.5' },
      CATEGORIES.PM25_SENSOR,
      TYPES.SENSOR.DECIMAL,
      UNITS.MICROGRAM_PER_CUBIC_METER,
      0,
      1000,
    ),
  [FEATURES.PM10]: () =>
    sensor(
      { en: 'PM10', fr: 'PM10', de: 'PM10', es: 'PM10' },
      CATEGORIES.PM10_SENSOR,
      TYPES.SENSOR.DECIMAL,
      UNITS.MICROGRAM_PER_CUBIC_METER,
      0,
      1000,
    ),
  // VOC and NO2: Dyson indexes from 0 (clean) to 10, not concentrations.
  [FEATURES.VOC]: () =>
    sensor(
      { en: 'VOC index', fr: 'Indice COV', de: 'VOC-Index', es: 'Índice COV' },
      CATEGORIES.VOC_INDEX_SENSOR,
      TYPES.VOC_INDEX_SENSOR.INTEGER,
      null,
      0,
      10,
    ),
  [FEATURES.NO2]: () =>
    sensor(
      { en: 'NO2 index', fr: 'Indice NO2', de: 'NO2-Index', es: 'Índice NO2' },
      CATEGORIES.NO2_SENSOR,
      TYPES.SENSOR.DECIMAL,
      null,
      0,
      10,
    ),
  [FEATURES.FORMALDEHYDE]: () =>
    sensor(
      { en: 'Formaldehyde', fr: 'Formaldéhyde', de: 'Formaldehyd', es: 'Formaldehído' },
      CATEGORIES.FORMALDEHYD_SENSOR,
      TYPES.SENSOR.DECIMAL,
      UNITS.MILLIGRAM_PER_CUBIC_METER,
      0,
      10,
    ),
  [FEATURES.HEPA_FILTER]: () =>
    sensor(
      {
        en: 'HEPA filter life',
        fr: 'Durée de vie filtre HEPA',
        de: 'Lebensdauer HEPA-Filter',
        es: 'Vida del filtro HEPA',
      },
      CATEGORIES.MAINTENANCE,
      TYPES.MAINTENANCE.LIFE_REMAINING,
      UNITS.PERCENT,
      0,
      100,
    ),
  [FEATURES.CARBON_FILTER]: () =>
    sensor(
      {
        en: 'Carbon filter life',
        fr: 'Durée de vie filtre charbon',
        de: 'Lebensdauer Aktivkohlefilter',
        es: 'Vida del filtro de carbón',
      },
      CATEGORIES.MAINTENANCE,
      TYPES.MAINTENANCE.LIFE_REMAINING,
      UNITS.PERCENT,
      0,
      100,
    ),
  // The Link models count the filter life in hours (4300 when new).
  [FEATURES.FILTER]: () =>
    sensor(
      {
        en: 'Filter life',
        fr: 'Durée de vie du filtre',
        de: 'Filterlebensdauer',
        es: 'Vida del filtro',
      },
      CATEGORIES.MAINTENANCE,
      TYPES.MAINTENANCE.LIFE_REMAINING,
      UNITS.HOURS,
      0,
      10000,
    ),
};

/**
 * The features a model has, in display order.
 * @param {ReturnType<import('../dyson/models.js').describeModel>} model
 * @returns {string[]}
 */
export function featureKeys(model) {
  const keys = [FEATURES.POWER, FEATURES.FAN_MODE, FEATURES.SPEED, FEATURES.AUTO];
  if (model.oscillation) {
    keys.push(FEATURES.OSCILLATION);
  }
  if (model.angles) {
    keys.push(FEATURES.OSCILLATION_ANGLE);
  }
  if (model.tilt) {
    keys.push(FEATURES.TILT);
  }
  keys.push(FEATURES.NIGHT_MODE);
  if (model.airflow) {
    keys.push(FEATURES.AIRFLOW_DIRECTION);
  }
  if (model.focus) {
    keys.push(FEATURES.FOCUS);
  }
  if (model.heater) {
    keys.push(FEATURES.HEATING, FEATURES.TARGET_TEMPERATURE);
  }
  if (model.humidifier) {
    keys.push(
      FEATURES.HUMIDIFICATION,
      FEATURES.AUTO_HUMIDITY,
      FEATURES.TARGET_HUMIDITY,
      FEATURES.WATER_HARDNESS,
    );
  }
  if (model.climateSensors) {
    keys.push(FEATURES.TEMPERATURE, FEATURES.HUMIDITY);
  }
  if (model.protocol === 'pure') {
    keys.push(FEATURES.PM25, FEATURES.PM10, FEATURES.VOC, FEATURES.NO2);
  } else {
    keys.push(FEATURES.VOC);
  }
  if (model.formaldehyde) {
    keys.push(FEATURES.FORMALDEHYDE);
  }
  if (model.protocol === 'pure') {
    keys.push(FEATURES.HEPA_FILTER, FEATURES.CARBON_FILTER);
  } else {
    keys.push(FEATURES.FILTER);
  }
  return keys;
}

export function deviceIds(gladys, serial) {
  return gladys.externalIds(DEVICE_TYPE, serial);
}

/**
 * The Gladys device of a Dyson product.
 * @param {object} gladys SDK instance
 * @param {{serial: string, name: string|null, productType: string}} dysonDevice
 * @param {ReturnType<import('../dyson/models.js').describeModel>} model
 * @param {string} [language] 'en', 'fr', 'de' or 'es': the language of the feature
 *   names (English for any other)
 */
export function buildDevice(gladys, dysonDevice, model, language = 'en') {
  const ids = deviceIds(gladys, dysonDevice.serial);
  const lang = FEATURE_NAME_LANGUAGES.includes(language) ? language : 'en';
  return {
    name: dysonDevice.name ?? `Dyson ${model.name}`,
    external_id: ids.device,
    // No Gladys polling: the device pushes its state changes, and the link
    // asks for the sensor data at the configured interval.
    should_poll: false,
    params: [
      { name: 'DYSON_SERIAL', value: dysonDevice.serial },
      { name: 'DYSON_PRODUCT_TYPE', value: model.productType },
      { name: 'DYSON_MODEL', value: model.name },
    ],
    features: featureKeys(model).map((key) => {
      const definition = DEFINITIONS[key]();
      const localized = (text) => (typeof text === 'string' ? text : (text[lang] ?? text.en));
      return {
        ...definition,
        name: localized(definition.name),
        ...(definition.supported_options
          ? {
              supported_options: definition.supported_options.map((option) => ({
                ...option,
                label: localized(option.label),
              })),
            }
          : {}),
        external_id: ids.feature(key),
      };
    }),
  };
}

/**
 * Which feature of the device an external id designates.
 * @returns {string|null} a FEATURES value
 */
export function featureKeyOf(gladys, serial, featureExternalId) {
  const ids = deviceIds(gladys, serial);
  return Object.values(FEATURES).find((key) => ids.feature(key) === featureExternalId) ?? null;
}

const onOff = (value) => (value === 'ON' ? 1 : value === 'OFF' ? 0 : null);

/** 1 while a pure-dialect device runs in auto (an unknown power counts as on, as in fanModeOf). */
function runningInAuto(state) {
  const auto = onOff(state.auto);
  if (auto === null) {
    return null;
  }
  return auto === 1 && state.fpwr !== 'OFF' ? 1 : 0;
}

/**
 * The Gladys fan mode of a product state.
 * @param {object} model
 * @param {object} state flat product state, as complete as known
 * @returns {number|null} a FAN_MODES value, null when the state does not say
 */
export function fanModeOf(model, state) {
  if (model.protocol === 'link') {
    if (state.fmod === 'OFF') {
      return FAN_MODES.OFF;
    }
    if (state.fmod === 'AUTO') {
      return FAN_MODES.AUTO;
    }
    if (state.fmod !== 'FAN') {
      return null;
    }
  } else {
    if (state.fpwr === 'OFF') {
      return FAN_MODES.OFF;
    }
    if (state.auto === 'ON') {
      return FAN_MODES.AUTO;
    }
    if (state.fpwr !== 'ON') {
      return null;
    }
  }
  // Manual: the speed picks the entry of the list, so the slider and the
  // list always agree (1-3 low, 4-6 medium, 7-10 high).
  const speed = readNumber(state.fnsp);
  if (speed === null) {
    return null;
  }
  if (speed <= LOW_MAX_SPEED) {
    return FAN_MODES.LOW;
  }
  return speed <= MEDIUM_MAX_SPEED ? FAN_MODES.MEDIUM : FAN_MODES.HIGH;
}

/**
 * The oscillation width the device is set to, as an option value.
 * @param {object} state flat product state, as complete as known
 * @returns {string|null} "45", "90", "180", "350", or null for another width
 */
export function oscillationAngleOf(state) {
  // The remote, the buttons and the 2021+ app keep the preset in `ancp` and
  // leave an old range in osal / osau: the preset wins.
  const preset = readNumber(state.ancp);
  if (OSCILLATION_ANGLES.includes(preset)) {
    return String(preset);
  }
  const low = readNumber(state.osal);
  const high = readNumber(state.osau);
  if (low === null || high === null) {
    return null;
  }
  // 5..355 is the app's 350°; a few degrees off is still the preset.
  const angle = OSCILLATION_ANGLES.find((width) => Math.abs(high - low - width) <= 3);
  return angle === undefined ? null : String(angle);
}

/**
 * The tilt the Big+Quiet is set to, as an option value.
 * @param {object} state flat product state, as complete as known
 * @returns {string|null} "0", "25", "50", "breeze", or null for a tilt range
 */
export function tiltOf(state) {
  if (state.anct === 'BRZE' || state.otal === TILT_BREEZE || state.otau === TILT_BREEZE) {
    return 'breeze';
  }
  const low = readNumber(state.otal);
  if (low === null || readNumber(state.otau) !== low || !TILTS.includes(String(low))) {
    return null;
  }
  return String(low);
}

/** The STATE-SET of a tilt: a fixed angle (both bounds), or the breeze. */
function tiltCommand(tilt) {
  if (tilt === 'breeze') {
    return { oton: 'ON', anct: 'BRZE', otal: TILT_BREEZE, otau: TILT_BREEZE };
  }
  const angle = pad4(Number(tilt));
  return { oton: 'OFF', anct: 'CUST', otal: angle, otau: angle };
}

/** "0045" -> "45", null outside 30-70 %. */
export function targetHumidityOf(state) {
  const target = readNumber(state.humt);
  return TARGET_HUMIDITIES.includes(target) ? String(target) : null;
}

/** "1350" -> "medium", null for a value the app does not offer. */
export function waterHardnessOf(state) {
  const entry = Object.entries(WATER_HARDNESS).find(([, value]) => value === state.wath);
  return entry ? entry[0] : null;
}

/**
 * The STATE-SET of an oscillation width: a range of that width around the
 * current centre, the way the Dyson app sets a preset on a 438. `ancp` CUST
 * makes the device use osal / osau. Choosing a width starts the oscillation.
 */
function oscillationAngleCommand(width, current) {
  const low = readNumber(current.osal);
  const high = readNumber(current.osau);
  const centre = low === null || high === null ? 180 : Math.round((low + high) / 2);
  let from = Math.round(centre - width / 2);
  from = Math.min(ANGLE_MAX - width, Math.max(ANGLE_MIN, from));
  const oson = current.oson === 'OION' || current.oson === 'OIOF' ? 'OION' : 'ON';
  return { oson, ancp: 'CUST', osal: pad4(from), osau: pad4(from + width) };
}

/**
 * Feature values carried by a product state message.
 * @param {object} model
 * @param {object} values flat product state (`fpwr`, `fnsp`...)
 * @param {object} [state] every value known so far, `values` included: the
 *   fan mode depends on several keys a STATE-CHANGE may not all repeat
 * @returns {Array<{key: string, value?: number, text?: string}>} `text` for a
 *   text feature (the oscillation angle)
 */
export function statesFromProductState(model, values, state = values) {
  const states = [];
  const add = (key, value) => {
    if (value !== null && value !== undefined && !Number.isNaN(value)) {
      states.push({ key, value });
    }
  };

  if (model.protocol === 'link') {
    if (values.fmod !== undefined) {
      add(FEATURES.POWER, values.fmod === 'OFF' ? 0 : 1);
      add(FEATURES.AUTO, values.fmod === 'AUTO' ? 1 : 0);
    }
    add(FEATURES.FILTER, readNumber(values.filf));
  } else {
    add(FEATURES.POWER, onOff(values.fpwr));
    // On only while the device runs in auto, like the Link dialect and the
    // mode list: an off device keeps its auto flag, and a switch left on
    // could not be used to turn it on in auto.
    if (values.fpwr !== undefined || values.auto !== undefined) {
      add(FEATURES.AUTO, runningInAuto(state));
    }
    add(FEATURES.HEPA_FILTER, readNumber(values.hflr));
    add(FEATURES.CARBON_FILTER, readNumber(values.cflr));
  }
  // "AUTO" while the auto mode drives the fan: no speed to show.
  add(FEATURES.SPEED, readNumber(values.fnsp));
  // The 2021+ models say OION / OIOF instead of ON / OFF.
  if (model.oscillation) {
    add(
      FEATURES.OSCILLATION,
      values.oson === 'ON' || values.oson === 'OION'
        ? 1
        : values.oson === 'OFF' || values.oson === 'OIOF'
          ? 0
          : null,
    );
  }
  if (model.tilt && ['anct', 'otal', 'otau'].some((key) => values[key] !== undefined)) {
    const tilt = tiltOf(state);
    if (tilt !== null) {
      states.push({ key: FEATURES.TILT, text: tilt });
    }
  }
  add(FEATURES.NIGHT_MODE, onOff(values.nmod));
  add(FEATURES.FAN_MODE, fanModeOf(model, state));
  if (model.angles && ['ancp', 'osal', 'osau'].some((key) => values[key] !== undefined)) {
    const angle = oscillationAngleOf(state);
    if (angle !== null) {
      states.push({ key: FEATURES.OSCILLATION_ANGLE, text: angle });
    }
  }
  if (model.airflow) {
    add(
      FEATURES.AIRFLOW_DIRECTION,
      values.fdir === 'ON' ? AIRFLOW.FORWARD : values.fdir === 'OFF' ? AIRFLOW.REVERSE : null,
    );
  }
  if (model.heater) {
    add(FEATURES.HEATING, values.hmod === 'HEAT' ? 1 : values.hmod === 'OFF' ? 0 : null);
    add(FEATURES.TARGET_TEMPERATURE, kelvinTenthsToCelsius(values.hmax));
  }
  if (model.focus) {
    add(FEATURES.FOCUS, onOff(values.ffoc));
  }
  if (model.humidifier) {
    add(FEATURES.HUMIDIFICATION, values.hume === 'HUMD' ? 1 : values.hume === 'OFF' ? 0 : null);
    add(FEATURES.AUTO_HUMIDITY, onOff(values.haut));
    const target = values.humt === undefined ? null : targetHumidityOf(state);
    if (target !== null) {
      states.push({ key: FEATURES.TARGET_HUMIDITY, text: target });
    }
    const hardness = values.wath === undefined ? null : waterHardnessOf(state);
    if (hardness !== null) {
      states.push({ key: FEATURES.WATER_HARDNESS, text: hardness });
    }
  }
  return states;
}

// The MyDyson app shows p25r / p10r / hchr. pm25 / pm10 / hcho are older
// fields that read differently (pm25/pm10 are capped at 149, their PM10 often
// below PM2.5): used only by a firmware without the new ones. Chosen by
// presence: "INIT" in the new field is no reading, not a reason to fall back.
const pick = (values, key, legacy) => (values[key] !== undefined ? values[key] : values[legacy]);

/**
 * Whether sensor data carries a temperature or humidity reading: the PC1
 * (438M) is not known to measure them (models.js), its data says.
 */
export function hasClimateReading(values) {
  return readNumber(values.tact) !== null || readNumber(values.hact) !== null;
}

/**
 * Whether sensor data carries a formaldehyde reading. The product type does not
 * say it for every model (a TP09 reports as 438E, like the TP07 without the
 * sensor): the data does.
 */
export function hasFormaldehydeReading(values) {
  return readNumber(pick(values, 'hchr', 'hcho')) !== null;
}

// VOC / NO2: the device sends ten times the index, the app shows it truncated.
function appIndex(raw) {
  const value = readNumber(raw);
  return value === null ? null : Math.floor(value / 10);
}

/**
 * Feature values carried by a sensor data message.
 * @returns {Array<{key: string, value: number}>}
 */
export function statesFromEnvironment(model, values) {
  const readings = [
    [FEATURES.TEMPERATURE, kelvinTenthsToCelsius(values.tact)],
    [FEATURES.HUMIDITY, readNumber(values.hact)],
  ];
  if (model.protocol === 'pure') {
    readings.push(
      [FEATURES.PM25, readNumber(pick(values, 'p25r', 'pm25'))],
      [FEATURES.PM10, readNumber(pick(values, 'p10r', 'pm10'))],
      [FEATURES.VOC, appIndex(values.va10)],
      [FEATURES.NO2, appIndex(values.noxl)],
    );
  } else {
    readings.push([FEATURES.VOC, readNumber(values.vact)]);
  }
  if (model.formaldehyde) {
    readings.push([FEATURES.FORMALDEHYDE, readNumber(pick(values, 'hchr', 'hcho'), 1000)]);
  }
  return readings.filter(([, value]) => value !== null).map(([key, value]) => ({ key, value }));
}

/**
 * The STATE-SET data for a Gladys command.
 * @param {object} model
 * @param {string} key a FEATURES value
 * @param {number|string} value value sent by Gladys (a string for a text feature)
 * @param {object} [current] last product state known (to speak the device's dialect)
 * @returns {object} STATE-SET `data`
 */
export function commandFor(model, key, value, current = {}) {
  const on = Number(value) > 0;
  const link = model.protocol === 'link';

  switch (key) {
    case FEATURES.POWER:
      return link ? { fmod: on ? 'FAN' : 'OFF' } : { fpwr: on ? 'ON' : 'OFF' };
    case FEATURES.AUTO:
      // Auto turns the device on, as a speed does: the auto flag alone leaves
      // an off pure-dialect device off. Leaving auto keeps the power as is.
      if (link) {
        return { fmod: on ? 'AUTO' : 'FAN' };
      }
      return on ? { fpwr: 'ON', auto: 'ON' } : { auto: 'OFF' };
    case FEATURES.FAN_MODE: {
      const mode = Math.round(Number(value));
      if (mode === FAN_MODES.OFF) {
        return commandFor(model, FEATURES.POWER, 0, current);
      }
      if (mode === FAN_MODES.AUTO) {
        return commandFor(model, FEATURES.AUTO, 1, current);
      }
      if (MODE_SPEEDS[mode] !== undefined) {
        return commandFor(model, FEATURES.SPEED, MODE_SPEEDS[mode], current);
      }
      break;
    }
    case FEATURES.SPEED: {
      // Choosing a speed means "this speed, now": power on, auto mode off.
      const speed = pad4(Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(Number(value)))));
      return link ? { fmod: 'FAN', fnsp: speed } : { fpwr: 'ON', auto: 'OFF', fnsp: speed };
    }
    case FEATURES.OSCILLATION:
      if (!model.oscillation) {
        break;
      }
      if (current.oson === 'OION' || current.oson === 'OIOF') {
        return { oson: on ? 'OION' : 'OIOF' };
      }
      return { oson: on ? 'ON' : 'OFF' };
    case FEATURES.TILT:
      if (model.tilt && TILTS.includes(String(value))) {
        return tiltCommand(String(value));
      }
      break;
    case FEATURES.FOCUS:
      if (model.focus) {
        return { ffoc: on ? 'ON' : 'OFF' };
      }
      break;
    case FEATURES.AUTO_HUMIDITY:
      if (model.humidifier) {
        return { haut: on ? 'ON' : 'OFF' };
      }
      break;
    case FEATURES.TARGET_HUMIDITY: {
      // A target means "this humidity": the automatic one is turned off.
      const target = Math.round(Number(value));
      if (model.humidifier && target >= TARGET_HUMIDITY_MIN && target <= TARGET_HUMIDITY_MAX) {
        return { haut: 'OFF', humt: pad4(target) };
      }
      break;
    }
    case FEATURES.WATER_HARDNESS:
      if (model.humidifier && WATER_HARDNESS[value] !== undefined) {
        return { wath: WATER_HARDNESS[value] };
      }
      break;
    case FEATURES.NIGHT_MODE:
      return { nmod: on ? 'ON' : 'OFF' };
    case FEATURES.OSCILLATION_ANGLE: {
      const width = Number(value);
      if (model.angles && OSCILLATION_ANGLES.includes(width)) {
        return oscillationAngleCommand(width, current);
      }
      break;
    }
    case FEATURES.AIRFLOW_DIRECTION:
      if (model.airflow) {
        return { fdir: Number(value) === AIRFLOW.REVERSE ? 'OFF' : 'ON' };
      }
      break;
    case FEATURES.HEATING:
      if (model.heater) {
        return { hmod: on ? 'HEAT' : 'OFF' };
      }
      break;
    case FEATURES.TARGET_TEMPERATURE:
      if (model.heater) {
        const celsius = Math.min(
          TARGET_TEMPERATURE_MAX,
          Math.max(TARGET_TEMPERATURE_MIN, Number(value)),
        );
        return { hmax: celsiusToKelvinTenths(celsius) };
      }
      break;
    case FEATURES.HUMIDIFICATION:
      if (model.humidifier) {
        return { hume: on ? 'HUMD' : 'OFF' };
      }
      break;
    default:
      break;
  }
  throw new Error(`The feature "${key}" of a ${model.name} cannot be controlled`);
}
