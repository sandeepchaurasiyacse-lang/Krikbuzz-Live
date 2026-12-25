import nodemailer from "nodemailer";

const BREVO_EMAIL_API_URL = "https://api.brevo.com/v3/smtp/email";

function emailProvider() {
  const configuredProvider = process.env.EMAIL_PROVIDER;
  const provider = configuredProvider || (process.env.BREVO_API_KEY ? "brevo" : "smtp");
  return String(provider).trim().toLowerCase();
}

function hasAppOrigin() {
  return Boolean(
    process.env.APP_ORIGIN ||
      process.env.RENDER_EXTERNAL_URL ||
      process.env.NODE_ENV !== "production"
  );
}

export function isEmailVerificationConfigured() {
  if (!hasAppOrigin()) return false;
  if (emailProvider() === "brevo") {
    return Boolean(process.env.BREVO_API_KEY && process.env.EMAIL_FROM);
  }
  if (emailProvider() !== "smtp") return false;

  const port = Number(process.env.SMTP_PORT || 465);
  return Boolean(
    process.env.SMTP_HOST &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASSWORD &&
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535
  );
}

export async function sendVerificationEmail(
  { to, verificationUrl },
  fetchImpl = globalThis.fetch
) {
  if (!isEmailVerificationConfigured()) {
    throw new Error("Email verification provider settings are incomplete.");
  }

  if (emailProvider() === "brevo") {
    const response = await fetchImpl(BREVO_EMAIL_API_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": process.env.BREVO_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sender: {
          email: process.env.EMAIL_FROM,
          ...(process.env.EMAIL_FROM_NAME ? { name: process.env.EMAIL_FROM_NAME } : {}),
        },
        to: [{ email: to }],
        subject: "Verify your Krikbuzz Live email",
        textContent: `Verify your email address to activate your Krikbuzz Live account:\n\n${verificationUrl}\n\nThis link expires in 24 hours. If you did not request this, you can ignore this email.`,
        htmlContent: `<p>Verify your email address to activate your Krikbuzz Live account:</p><p><a href="${verificationUrl}">Verify email</a></p><p>This link expires in 24 hours. If you did not request this, you can ignore this email.</p>`,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const details = (await response.text()).slice(0, 300);
      throw new Error(`Brevo email API request failed (${response.status}): ${details}`);
    }
    return;
  }

  const port = Number(process.env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE
      ? process.env.SMTP_SECURE.toLowerCase() === "true"
      : port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASSWORD.replace(/\s+/g, ""),
    },
    connectionTimeout: 10_000,
    socketTimeout: 15_000,
  });

  await transporter.sendMail({
    from: process.env.EMAIL_FROM || process.env.SMTP_USER,
    to,
    subject: "Verify your Krikbuzz Live email",
    text: `Verify your email address to activate your Krikbuzz Live account:\n\n${verificationUrl}\n\nThis link expires in 24 hours. If you did not request this, you can ignore this email.`,
    html: `<p>Verify your email address to activate your Krikbuzz Live account:</p><p><a href="${verificationUrl}">Verify email</a></p><p>This link expires in 24 hours. If you did not request this, you can ignore this email.</p>`,
  });
}
