declare function load(onError: (error: unknown) => never): {
  app: typeof import('firebase-admin/app');
  messaging: typeof import('firebase-admin/messaging');
};
export = load;
