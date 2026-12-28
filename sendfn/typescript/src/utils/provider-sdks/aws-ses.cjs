module.exports = function load(onError) {
  try {
    return require('@aws-sdk/client-ses');
  } catch (error) {
    return onError(error);
  }
};
