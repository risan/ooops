export type MailEnv = Env & Required<Pick<Env, "EMAIL" | "ALERT_EMAIL" | "ALERT_FROM">>;

export function canMail(env: Env): env is MailEnv {
  return Boolean(env.EMAIL && env.ALERT_EMAIL && env.ALERT_FROM);
}

export async function sendMail(env: MailEnv, mail: { subject: string; text: string; html: string }): Promise<boolean> {
  try {
    await env.EMAIL.send({ from: { name: "Ooops!", email: env.ALERT_FROM }, to: env.ALERT_EMAIL, ...mail });

    return true;
  } catch (error) {
    // The name and code only: the message of a mail error can hold the address.
    const { name, code } = Object(error) as { name?: unknown; code?: unknown };
    console.error("alert mail failed", name, code);

    return false;
  }
}
