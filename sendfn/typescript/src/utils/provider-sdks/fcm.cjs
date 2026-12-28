module.exports = function load(onError) {
  try {
    // Modular entry points exist in Firebase Admin 12 and 14; the namespaced API was removed in 14.
    return {
      app: require('firebase-admin/app'),
      messaging: require('firebase-admin/messaging'),
    };
  } catch (error) {
    return onError(error);
  }
};
