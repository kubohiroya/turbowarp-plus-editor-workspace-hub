// The YAML parser and the JSON Schema validator for the actor state (spike/www/actor-state.js).
import YAML from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import schema from './actor-state/actor-state.schema.json';
const ajv = new Ajv2020({allErrors: true, strict: true, allowUnionTypes: true});
globalThis.actorStateLibs = {YAML, schema, validate: ajv.compile(schema)};
