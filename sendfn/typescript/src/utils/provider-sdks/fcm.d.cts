declare function load(onError: (error: unknown) => never): typeof import('firebase-admin');
export = load;
