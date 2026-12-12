/**
 * Email Service
 * Handles sending emails for user invitations and password resets
 */

import nodemailer from "nodemailer";
import { publicSiteUrl } from "../../shared/deployment.js";
import { getCurrentConfig } from "./config.js";
import { error, info } from "./utils/logger.js";
import { translateBackend, getGlobalLocale } from "./i18n-backend.js";

export interface EmailConfig {
  enabled: boolean;
  smtp: {
    host: string;
    port: number;
    secure: boolean; // true for 465, false for other ports
    auth: {
      user: string;
      pass: string;
    };
  };
  from: {
    name: string;
    address: string;
  };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Translation files contain trusted formatting like <strong>. Only interpolate
// escaped user-supplied variables in HTML. Replace each placeholder once so a
// display name containing {{siteName}} or $& is preserved literally.
function translator(locale: string, html = false) {
  return (key: string, variables: Record<string, string> = {}) =>
    translateBackend(key, locale).replace(/{{\s*(\w+)\s*}}/g, (match, name) => {
      if (!Object.prototype.hasOwnProperty.call(variables, name)) return match;
      const value = String(variables[name]);
      return html ? escapeHtml(value) : value;
    });
}

// Account emails contain bearer links and must have exactly one recipient.
// Never pass a user-supplied address list to the mail transport.
function singleMailbox(value: string): boolean {
  return typeof value === 'string' && value.length <= 254 &&
    /^[^\s@]+@[^\s@]+$/.test(value) && !/[,;:<>()"\\[\]\x00-\x1f\x7f]/.test(value);
}

/**
 * Get email configuration from config.json
 */
function getEmailConfig(): EmailConfig | null {
  const config = getCurrentConfig();
  return config.email || null;
}

/**
 * Check if email service is enabled
 */
export function isEmailServiceEnabled(): boolean {
  const emailConfig = getEmailConfig();
  return emailConfig?.enabled === true;
}

/**
 * Generate invitation URL for manual sharing (when email is disabled)
 */
export function generateInvitationUrl(inviteToken: string): string {
  const config = getCurrentConfig();

  const frontendUrl = publicSiteUrl(config) || "http://localhost:3000";

  return `${frontendUrl}/invite/${encodeURIComponent(inviteToken)}`;
}

/**
 * Create nodemailer transporter
 */
function createTransporter() {
  const emailConfig = getEmailConfig();

  if (emailConfig?.enabled !== true || !emailConfig.smtp?.host ||
      !singleMailbox(emailConfig.from?.address)) {
    return null;
  }

  return nodemailer.createTransport({
    host: emailConfig.smtp.host,
    port: emailConfig.smtp.port,
    secure: emailConfig.smtp.secure,
    requireTLS: !emailConfig.smtp.secure && !!emailConfig.smtp.auth?.user,
    auth: emailConfig.smtp.auth?.user ? {
      user: emailConfig.smtp.auth.user,
      pass: emailConfig.smtp.auth.pass,
    } : undefined,
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

/**
 * Send user invitation email
 */
export async function sendInvitationEmail(
  toEmail: string,
  inviteToken: string,
  inviterName: string,
  language: string = getGlobalLocale()
): Promise<boolean> {
  if (!singleMailbox(toEmail)) return false;
  const transporter = createTransporter();
  const emailConfig = getEmailConfig();

  if (!transporter || !emailConfig) {
    error("[Email] Email service not configured - cannot send invitation");
    return false;
  }

  const config = getCurrentConfig();
  const siteName = String(config.branding?.siteName || "Galleria");

  const frontendUrl = publicSiteUrl(config) || "http://localhost:3000";

  const inviteUrl = `${frontendUrl}/invite/${encodeURIComponent(inviteToken)}`;

  // Get avatar URL
  const avatarPath = config.branding?.avatarPath || "/photos/avatar.png";
  const avatarUrl = `${frontendUrl}/${String(avatarPath).replace(/^\/+/, '')}`;

  const t = translator(language);
  const h = translator(language, true);
  info(`[Email] Sending invitation email in language: ${language}`);

  const mailOptions = {
    from: { name: emailConfig.from.name || siteName, address: emailConfig.from.address },
    to: { name: '', address: toEmail },
    subject: t('email.invitation.subject', { siteName }),
    html: `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${h('email.invitation.title', { siteName })}</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.6;
            color: #333;
            max-width: 600px;
            margin: 0 auto;
            padding: 20px;
          }
          .container {
            background-color: #f9f9f9;
            border-radius: 8px;
            padding: 30px;
            margin: 20px 0;
          }
          .avatar {
            width: 80px;
            height: 80px;
            border-radius: 50%;
            object-fit: cover;
            margin-bottom: 20px;
          }
          .button {
            display: inline-block;
            background-color: #166534;
            color: white;
            text-decoration: none;
            padding: 12px 30px;
            border-radius: 6px;
            margin: 20px 0;
            font-weight: 600;
          }
          .footer {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #ddd;
            font-size: 0.9em;
            color: #666;
          }
          .code {
            background-color: #f0f0f0;
            padding: 10px;
            border-radius: 4px;
            font-family: monospace;
            word-break: break-all;
            margin: 10px 0;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(siteName)}" class="avatar" />
          <h1>${h('email.invitation.title', { siteName })}</h1>
          <p>${h('email.invitation.greeting')}</p>
          <p>${h('email.invitation.body', { inviterName, siteName })}</p>
          <p>${h('email.invitation.instructions')}</p>
          <a href="${escapeHtml(inviteUrl)}" class="button">${h('email.invitation.button')}</a>
          <p>${h('email.invitation.orCopyLink')}</p>
          <div class="code">${escapeHtml(inviteUrl)}</div>
          <p><strong>${h('email.invitation.expiry')}</strong></p>
          <div class="footer">
            <p>${h('email.invitation.footerIgnore')}</p>
            <p>${h('email.invitation.footerAutomatic')}</p>
          </div>
        </div>
      </body>
      </html>
    `,
    text: `
${t('email.invitation.title', { siteName })}

${t('email.invitation.body', { inviterName, siteName }).replace(/<\/?strong>/g, '')}

${t('email.invitation.instructions')}
${inviteUrl}

${t('email.invitation.expiry')}

${t('email.invitation.footerIgnore')}
    `.trim(),
  };

  try {
    await transporter.sendMail(mailOptions);
    info("[Email] Invitation sent");
    return true;
  } catch {
    error("[Email] Failed to send invitation");
    return false;
  }
}

/**
 * Send password reset email
 */
export async function sendPasswordResetEmail(
  toEmail: string,
  resetToken: string,
  userName: string | null,
  language: string = getGlobalLocale()
): Promise<boolean> {
  if (!singleMailbox(toEmail)) return false;
  const transporter = createTransporter();
  const emailConfig = getEmailConfig();

  if (!transporter || !emailConfig) {
    error("[Email] Email service not configured - cannot send password reset");
    return false;
  }

  const config = getCurrentConfig();
  const siteName = String(config.branding?.siteName || "Galleria");

  const frontendUrl = publicSiteUrl(config) || "http://localhost:3000";

  const resetUrl = `${frontendUrl}/reset-password/${encodeURIComponent(resetToken)}`;

  // Get avatar URL
  const avatarPath = config.branding?.avatarPath || "/photos/avatar.png";
  const avatarUrl = `${frontendUrl}/${String(avatarPath).replace(/^\/+/, '')}`;

  const t = translator(language);
  const h = translator(language, true);
  info(`[Email] Sending password reset email in language: ${language}`);
  
  const greeting = userName 
    ? t('email.passwordReset.greeting', { userName })
    : t('email.passwordReset.greetingFallback');

  const mailOptions = {
    from: { name: emailConfig.from.name || siteName, address: emailConfig.from.address },
    to: { name: '', address: toEmail },
    subject: t('email.passwordReset.subject', { siteName }),
    html: `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${h('email.passwordReset.title')} - ${escapeHtml(siteName)}</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.6;
            color: #333;
            max-width: 600px;
            margin: 0 auto;
            padding: 20px;
          }
          .container {
            background-color: #f9f9f9;
            border-radius: 8px;
            padding: 30px;
            margin: 20px 0;
          }
          .avatar {
            width: 80px;
            height: 80px;
            border-radius: 50%;
            object-fit: cover;
            margin-bottom: 20px;
          }
          .button {
            display: inline-block;
            background-color: #b91c1c;
            color: white;
            text-decoration: none;
            padding: 12px 30px;
            border-radius: 6px;
            margin: 20px 0;
            font-weight: 600;
          }
          .footer {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #ddd;
            font-size: 0.9em;
            color: #666;
          }
          .code {
            background-color: #f0f0f0;
            padding: 10px;
            border-radius: 4px;
            font-family: monospace;
            word-break: break-all;
            margin: 10px 0;
          }
          .warning {
            background-color: #fef2f2;
            border-left: 4px solid #ef4444;
            padding: 12px;
            margin: 20px 0;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(siteName)}" class="avatar" />
          <h1>${h('email.passwordReset.title')}</h1>
          <p>${escapeHtml(greeting)}</p>
          <p>${h('email.passwordReset.body', { siteName })}</p>
          <p>${h('email.passwordReset.instructions')}</p>
          <a href="${escapeHtml(resetUrl)}" class="button">${h('email.passwordReset.button')}</a>
          <p>${h('email.passwordReset.orCopyLink')}</p>
          <div class="code">${escapeHtml(resetUrl)}</div>
          <div class="warning">
            <strong>${h('email.passwordReset.warningTitle')}</strong>
            <ul>
              <li>${h('email.passwordReset.warningExpiry')}</li>
              <li>${h('email.passwordReset.warningIgnore')}</li>
              <li>${h('email.passwordReset.warningNoChange')}</li>
            </ul>
          </div>
          <div class="footer">
            <p>${h('email.passwordReset.footerAutomatic')}</p>
            <p>${h('email.passwordReset.footerContact')}</p>
          </div>
        </div>
      </body>
      </html>
    `,
    text: `
${t('email.passwordReset.subject', { siteName })}

${greeting}

${t('email.passwordReset.body', { siteName }).replace(/<\/?strong>/g, '')}

${t('email.passwordReset.instructions')}
${resetUrl}

${t('email.passwordReset.warningTitle')}
- ${t('email.passwordReset.warningExpiry')}
- ${t('email.passwordReset.warningIgnore')}
- ${t('email.passwordReset.warningNoChange')}

${t('email.passwordReset.footerAutomatic')}
    `.trim(),
  };

  try {
    await transporter.sendMail(mailOptions);
    info("[Email] Password reset sent");
    return true;
  } catch {
    error("[Email] Failed to send password reset");
    return false;
  }
}

/**
 * Test email configuration
 */
export async function testEmailConfig(): Promise<{
  success: boolean;
  error?: string;
}> {
  const transporter = createTransporter();

  if (!transporter) {
    return { success: false, error: "Email service not configured" };
  }

  try {
    await transporter.verify();
    return { success: true };
  } catch {
    return { success: false, error: "SMTP verification failed" };
  }
}

/**
 * Send a test email to verify SMTP configuration
 */
export async function sendTestEmail(toEmail: string, language: string = getGlobalLocale()): Promise<boolean> {
  if (!singleMailbox(toEmail)) return false;
  const transporter = createTransporter();
  const emailConfig = getEmailConfig();

  if (!transporter || !emailConfig) {
    error("[Email] Email service not configured - cannot send test email");
    return false;
  }

  const config = getCurrentConfig();
  const siteName = String(config.branding?.siteName || "Galleria");

  const t = translator(language);
  const h = translator(language, true);
  info(`[Email] Test email language: ${language}`);
  
  const timestamp = new Date().toLocaleString();

  const mailOptions = {
    from: { name: emailConfig.from.name || siteName, address: emailConfig.from.address },
    to: { name: '', address: toEmail },
    subject: t('email.test.subject', { siteName }),
    html: `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Test Email</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.6;
            color: #333;
            max-width: 600px;
            margin: 0 auto;
            padding: 20px;
          }
          .container {
            background-color: #f9f9f9;
            border-radius: 8px;
            padding: 30px;
            margin: 20px 0;
          }
          .success {
            color: #166534;
            font-size: 3rem;
            margin-bottom: 20px;
          }
          .footer {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #ddd;
            font-size: 0.9em;
            color: #666;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="success">${h('email.test.success')}</div>
          <h1>${h('email.test.title')}</h1>
          <p>${h('email.test.body1')}</p>
          <p>${h('email.test.body2', { siteName })}</p>
          <div class="footer">
            <p>${h('email.test.footerTimestamp', { timestamp })}</p>
            <p>${h('email.test.footerIgnore')}</p>
          </div>
        </div>
      </body>
      </html>
    `,
    text: `
${t('email.test.title')}

${t('email.test.success')} ${t('email.test.body1')}

${t('email.test.body2', { siteName }).replace(/<\/?strong>/g, '')}

${t('email.test.footerTimestamp', { timestamp })}
${t('email.test.footerIgnore')}
    `.trim(),
  };

  try {
    await transporter.sendMail(mailOptions);
    info("[Email] Test email sent");
    return true;
  } catch {
    error("[Email] Failed to send test email");
    return false;
  }
}
