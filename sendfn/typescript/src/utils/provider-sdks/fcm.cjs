module.exports = function load(onError) {
  try {
    return require('firebase-admin');
  } catch (error) {
    return onError(error);
  }
};
