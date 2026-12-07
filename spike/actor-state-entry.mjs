// The YAML parser and the JSON Schema validators for the actor state (spike/www/actor-state.js): the
// general schema, and the schema of one use of it (the state a run starts from), which refers to it.
import YAML from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import schema from './actor-state/actor-state.schema.json';
import startSchema from './actor-state/start.schema.json';
const ajv = new Ajv2020({allErrors: true, strict: true, allowUnionTypes: true});
ajv.addSchema(schema);
globalThis.actorStateLibs = {YAML, validators: {state: ajv.getSchema(schema.$id), start: ajv.compile(startSchema)}};
