export default {
  adapter: { type: 'drizzle', drizzle: { dialect: 'postgres' } },
  libraries: ['./src/auth.schema.mjs'],
  migrationsDir: './migrations',
};
