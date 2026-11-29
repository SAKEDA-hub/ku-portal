/* Основной режим — интерфейс и API на одном alwaysdata-хосте.
 * Адрес ниже нужен только старой копии интерфейса на GitHub Pages.
 */
(function () {
  var KU_BACKEND_URL = 'https://ku-portal.alwaysdata.net';
  var onPages = /\.github\.io$/i.test(location.hostname);
  // The isolated Alwaysdata test deployment lives under /test/ on the same host.
  // Keep every API/service request beneath that prefix so it cannot reach production.
  var path = location.pathname;
  window.KU_BASE_PATH = path === '/test' || path.indexOf('/test/') === 0 ? '/test' : '';
  window.KU_API_BASE = onPages ? KU_BACKEND_URL.replace(/\/+$/, '') : window.KU_BASE_PATH;
})();
