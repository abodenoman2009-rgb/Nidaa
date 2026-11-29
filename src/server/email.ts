import nodemailer from 'nodemailer';

export function isSmtpConfigured(): boolean {
  return Boolean(
    process.env.SMTP_HOST?.trim() &&
      process.env.SMTP_USER?.trim() &&
      process.env.SMTP_PASS?.trim()
  );
}

export async function sendAccountEmail(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{ deliveredViaSmtp: boolean }> {
  if (!isSmtpConfigured()) {
    return { deliveredViaSmtp: false };
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST!.trim(),
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER!.trim(),
      pass: process.env.SMTP_PASS!.trim(),
    },
  });

  await transporter.sendMail({
    from: process.env.SMTP_FROM?.trim() || process.env.SMTP_USER!.trim(),
    to: params.to,
    subject: params.subject,
    text: params.text,
    html: params.html,
  });

  return { deliveredViaSmtp: true };
}
