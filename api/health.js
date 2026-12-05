export default function handler(_request, response) {
  response.status(200).json({ ok: true, service: 'dhan-daily', time: new Date().toISOString() });
}
