export function getSchema() {
  return {
    version: 2,
    schemas: [{
      modelName: 'profiles',
      fields: {
        id: { type: 'string', required: true, primaryKey: true },
        displayName: { type: 'string', fieldName: 'display_name', maxLength: 80 },
      },
    }],
  };
}

export function goldenProfile(config) {
  return {
    [Symbol.for('superfunctions.app')]: {
      libraryName: 'golden-profile',
      packageName: '@superfunctions/golden-profile',
    },
    config,
    getSchema,
  };
}
