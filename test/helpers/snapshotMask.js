// Masks the values that change from run to run (ids, times, order numbers,
// payment references, codes, phone numbers, emails, upload names) so a
// snapshot compares only what the code decides.
const mask = (text) =>
  text
    .replace(/OFK-\d{8}-[0-9A-F]{6}/g, '<order_number>')
    .replace(/\b[A-Z_]+-\d{13}-\d{6}\b/g, '<reference>')
    .replace(/\b(SD|DQ|SDQ|QT)-[A-Z0-9-]{4,}\b/g, '<$1-reference>')
    // Kitchen ticket codes: the department prefix and the order number's random part (e.g. "K144BFA", "KFDCDFC").
    .replace(/"code":"[A-Z]{1,4}[0-9A-F]{6}"/g, '"code":"<ticket_code>"')
    // Till and seat payment references (random hex).
    .replace(/\b(STAFF|SEAT)-[0-9A-F]{16,}\b/g, '<$1-reference>')
    .replace(/"code":"(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,12}"/g, '"code":"<ticket_code>"')
    .replace(/[0-9a-f]{32,}/g, '<hash>')
    .replace(/[0-9a-f]{24}/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/"(pickup_code|otp_code)":"\d{4,6}"/g, '"$1":"<code>"')
    // A handover or delivery code written in a message ("...this code ...: 123456").
    .replace(/(code[^"\d]{0,60})\d{6}\b/g, '$1<code>')
    .replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '<dd/mm/yyyy>')
    .replace(/\b([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?\b/g, '<hh:mm>')
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]* \d{1,2} [A-Z][a-z]+/g, '<date>')
    .replace(/\+?(250)?07\d{8}/g, '<phone>')
    .replace(/kitchenlink_\d+_test/g, '<db>')
    .replace(/[a-z0-9.-]*\.\d{3,}@kitchenlink\.test/g, '<email>')
    .replace(/\/uploads\/[^"]+/g, '/uploads/<file>')
    .replace(/"request_id":"[^"]*"/g, '"request_id":"<request_id>"');

const masked = (value) => {
  try {
    return JSON.parse(mask(JSON.stringify(value === undefined ? null : value)));
  } catch {
    return '<unserializable>';
  }
};

module.exports = { mask, masked };
