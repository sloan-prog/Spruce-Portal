// Twilio SMS — env-gated. Dormant (returns {sent:false}) until TWILIO_ACCOUNT_SID,
// TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER are set in Vercel. No Twilio SDK
// dependency: calls the REST API directly. Never put credentials in code.
export async function sendSms({ to, body }) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) return { sent: false, reason: 'twilio-not-configured' };
  if (!to) return { sent: false, reason: 'no-recipient-number' };
  try {
    const params = new URLSearchParams({ To: to, From: from, Body: body });
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    if (!resp.ok) {
      const t = await resp.text();
      return { sent: false, reason: 'twilio-error', detail: t.slice(0, 200) };
    }
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: 'exception', detail: String(e).slice(0, 200) };
  }
}
