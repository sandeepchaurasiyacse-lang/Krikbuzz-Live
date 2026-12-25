import nodemailer from "nodemailer";

export function isEmailVerificationConfigured() {
  const port = Number(process.env.SMTP_PORT || 465);
  return Boolean(
    process.env.SMTP_HOST &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASSWORD &&
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535 &&
      (process.env.APP_ORIGIN || process.env.RENDER_EXTERNAL_URL ||
        process.env.NODE_ENV !== "production")
  );
}

export async function sendVerificationEmail({ to, verificationUrl }) {
  if (!isEmailVerificationConfigured()) {
    throw new Error("Email verification SMTP settings are incomplete.");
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
