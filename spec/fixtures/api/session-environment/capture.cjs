module.exports = function captureEnvironment() {
  return {
    locale: new Intl.DateTimeFormat().resolvedOptions().locale,
    numberLocale: new Intl.NumberFormat().resolvedOptions().locale,
    timezoneId: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: navigator.language,
    languages: [...navigator.languages],
    winterOffset: new Date('2026-01-15T12:00:00Z').getTimezoneOffset(),
    summerOffset: new Date('2026-07-15T12:00:00Z').getTimezoneOffset(),
    number: new Intl.NumberFormat().format(1234.5)
  };
};
