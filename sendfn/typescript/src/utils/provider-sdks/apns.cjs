module.exports = function load(onError) {
  try {
    return require('apns2');
  } catch (error) {
    return onError(error);
  }
};
