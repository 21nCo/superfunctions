import type { ValidateFunction } from 'ajv';
import type { DesignV1 } from './types';

declare const validate: ValidateFunction<DesignV1>;
export default validate;
