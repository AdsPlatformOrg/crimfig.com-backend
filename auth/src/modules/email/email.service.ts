import { Injectable } from '@nestjs/common';
import { BrevoClient } from '@getbrevo/brevo';
import { config } from '../../config/config';
import { type NoticeKind, securityNoticeText } from './security-notice-text';
import { CrimfigLogger, escapeHtml, sanitizeMonitorString } from '@crimfig/shared';

export interface WithdrawalCodeEmail { code: string; amountUsdCents: number; bankName: string; accountEnding: string }
export interface ErrorAlertEmailDeliveryResult {
  accepted: boolean;
  providerMessageId?: string;
  error?: string;
}

export interface ErrorAlertCardTemplateInput {
  kind: 'initial' | 'window_summary';
  environment: string;
  service: string;
  httpMethod: string;
  normalizedRoute: string;
  statusCode: number;
  errorCategory: string;
  safeSummary: string;
  requestId: string;
  correlationId?: string | null;
  occurrenceCount: number;
  windowStartedAt: Date | string;
  windowEndsAt: Date | string;
  railwayLogUrl: string;
  monitorUrl: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// EmailService — Brevo Transactional Email
//
// All outbound emails go through this service. Never send emails directly
// from controllers or other services — always inject and call EmailService.
// ─────────────────────────────────────────────────────────────────────────────

@Injectable()
export class EmailService {
  private readonly client: BrevoClient | null = null;
  private readonly logger = new CrimfigLogger(EmailService.name, 'auth-api');

  constructor() {
    try {
      if (config.EMAIL.BREVO_API_KEY) {
        this.client = new BrevoClient({ apiKey: config.EMAIL.BREVO_API_KEY });
      }
    } catch (err: any) {
      this.logger.warn('Failed to initialize Brevo client:', err.message);
      this.client = null;
    }
  }

  // ── Private helper ───────────────────────────────────────────────────────

  async sendSupportEmail(params: { to: string; bcc?: string; subject: string; textContent: string }): Promise<ErrorAlertEmailDeliveryResult> {
    if (!this.client) return { accepted: false, error: 'BREVO_CLIENT_NOT_INITIALIZED' };
    try {
      await this.client.transactionalEmails.sendTransacEmail({
        sender: { name: config.EMAIL.FROM_NAME, email: config.EMAIL.FROM },
        to: [{ email: params.to }], ...(params.bcc ? { bcc: [{ email: params.bcc }] } : {}),
        subject: params.subject, textContent: params.textContent,
      });
      return { accepted: true };
    } catch { return { accepted: false, error: 'SUPPORT_MAIL_FAILED' }; }
  }

  private async send(params: {
    to: { email: string; name?: string };
    subject: string;
    htmlContent: string;
    textContent?: string;
  }): Promise<boolean> {
    if (!this.client) {
      this.logger.warn('Brevo client not initialized. Skipping email send.', { to: params.to.email, subject: params.subject });
      return false;
    }

    try {
      await this.client.transactionalEmails.sendTransacEmail({
        sender: { name: config.EMAIL.FROM_NAME, email: config.EMAIL.FROM },
        to: [{ email: params.to.email, name: params.to.name }],
        subject: params.subject,
        htmlContent: params.htmlContent,
        textContent: params.textContent ?? params.subject,
      });
      this.logger.log('Email sent successfully via Brevo', { to: params.to.email, subject: params.subject });
      return true;
    } catch (err: unknown) {
      this.logger.error('Failed to send email via Brevo', String(err), { to: params.to.email, subject: params.subject });
      return false;
    }
  }

  // ── Public Methods ───────────────────────────────────────────────────────

  /**
   * Send email address verification link.
   * The token is a signed JWT that lasts 24 hours. True means the email provider accepted the email.
   */
  async sendVerificationEmail(to: { email: string; name?: string }, token: string): Promise<boolean> {
    return this.send({ to, ...this.buildVerificationEmail(to.name, token) });
  }

  private buildVerificationEmail(name: string | undefined, token: string) {
    const verifyUrl = `${config.APP.AUTH_WEB_URL}/verify-email?token=${encodeURIComponent(token)}`;
    return {
      subject: 'Confirm your CrimFig email address',
      textContent: `Confirm your email\n\nOpen this link to confirm your email address. You need to do this before you can add money or show ads. The link works for 24 hours.\n\n${verifyUrl}\n\nIf you did not create a CrimFig account, you can safely ignore this email.`,
      htmlContent: `
        <div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
          <h2 style="color:#171B2A;font-weight:700;">Confirm your email</h2>
          <p>Hi${name ? ` ${escapeHtml(name)}` : ''},</p>
          <p>Press the button below to confirm your email address. You need to do this before you can add money or show ads. This link works for <strong>24 hours</strong>.</p>
          <p style="margin:32px 0;">
            <a href="${verifyUrl}"
               style="background:#D4143A;color:#ffffff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
              Confirm email
            </a>
          </p>
          <p style="color:#6B7280;font-size:13px;">Or copy this URL: <code>${verifyUrl}</code></p>
          <hr style="border:none;border-top:1px solid #E5E7EB;margin:24px 0;">
          <p style="color:#9CA3AF;font-size:12px;">If you did not create a CrimFig account, you can safely ignore this email.</p>
        </div>
      `,
    };
  }

  /**
   * Send a password reset link.
   * The token is a signed JWT (15-minute expiry).
   */
  async sendPasswordResetEmail(to: { email: string; name?: string }, token: string): Promise<void> {
    await this.send({ to, ...this.buildPasswordResetEmail(to.name, token) });
  }

  private buildPasswordResetEmail(name: string | undefined, token: string) {
    const resetUrl = `${config.APP.AUTH_WEB_URL}/reset-password?token=${encodeURIComponent(token)}`;
    return {
      subject: 'Reset your CrimFig password',
      htmlContent: `
        <div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
          <h2 style="color:#171B2A;font-weight:700;">Reset your password</h2>
          <p>Hi${name ? ` ${escapeHtml(name)}` : ''},</p>
          <p>We received a request to reset the password for your CrimFig account. Click below — this link expires in <strong>15 minutes</strong>.</p>
          <p style="margin:32px 0;">
            <a href="${resetUrl}"
               style="background:#D4143A;color:#ffffff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
              Reset Password
            </a>
          </p>
          <p style="color:#6B7280;font-size:13px;">Or copy this URL: <code>${resetUrl}</code></p>
          <hr style="border:none;border-top:1px solid #E5E7EB;margin:24px 0;">
          <p style="color:#9CA3AF;font-size:12px;">If you did not request a password reset, your account is safe — no action is needed.</p>
        </div>
      `,
    };
  }

  /**
   * Send an organisation invitation email.
   * @param inviteToken - Signed token encoding the invite (orgId + userId + role)
   */
  async sendOrgInviteEmail(params: {
    to: { email: string; name?: string };
    orgName: string;
    inviterName: string;
    role: string;
    inviteToken: string;
  }): Promise<void> {
    await this.send({ to: params.to, ...this.buildOrgInviteEmail(params.to.name, params) });
  }

  private buildOrgInviteEmail(name: string | undefined, params: {
    orgName: string;
    inviterName: string;
    role: string;
    inviteToken: string;
  }) {
    const acceptUrl = `${config.APP.AUTH_WEB_URL}/org/accept-invite?token=${encodeURIComponent(params.inviteToken)}`;
    return {
      subject: `You've been invited to join ${params.orgName} on CrimFig`,
      htmlContent: `
        <div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
          <h2 style="color:#171B2A;font-weight:700;">Organisation Invitation</h2>
          <p>Hi${name ? ` ${escapeHtml(name)}` : ''},</p>
          <p><strong>${escapeHtml(params.inviterName)}</strong> has invited you to join <strong>${escapeHtml(params.orgName)}</strong> on CrimFig as a <strong>${escapeHtml(params.role)}</strong>.</p>
          <p style="margin:32px 0;">
            <a href="${acceptUrl}"
               style="background:#D4143A;color:#ffffff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
              Accept Invitation
            </a>
          </p>
          <p style="color:#6B7280;font-size:13px;">Or copy this URL: <code>${acceptUrl}</code></p>
          <hr style="border:none;border-top:1px solid #E5E7EB;margin:24px 0;">
          <p style="color:#9CA3AF;font-size:12px;">If you did not expect this invitation, you can safely ignore this email.</p>
        </div>
      `,
    };
  }

  /** The code is only in the body, never in the subject or a log. True means the email provider accepted it. */
  async sendWithdrawalCode(to: { email: string }, details: WithdrawalCodeEmail): Promise<boolean> {
    return this.send({ to, ...this.buildWithdrawalCode(details) });
  }
  private buildWithdrawalCode({ code, amountUsdCents, bankName, accountEnding }: WithdrawalCodeEmail) {
    const request = `$${(amountUsdCents / 100).toFixed(2)} to ${bankName}, account ending ${accountEnding}`;
    const warning = 'Never share this code. CrimFig staff will never ask for it. If you did not ask for this withdrawal, change your password and contact support right away.';
    return { subject: 'Your CrimFig withdrawal code',
      textContent: `Your code is ${code}\n\nUse it to confirm this withdrawal: ${request}.\nIt works once and expires in 10 minutes.\n\n${warning}`,
      htmlContent: `<div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
        <h2 style="font-weight:700;">Confirm your withdrawal</h2><p>${escapeHtml(request)}</p>
        <p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:24px 0;">${code}</p>
        <p>This code works once and expires in 10 minutes.</p><p>${warning}</p></div>` };
  }

  /** For staff sign-in only. The code is only in the body, never in the subject or a log. */
  async sendSignInCode(to: { email: string }, details: { code: string; minutes: number }): Promise<boolean> {
    return this.send({ to, ...this.buildSignInCode(details) });
  }
  private buildSignInCode({ code, minutes }: { code: string; minutes: number }) {
    const use = `It works once and expires in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
    const warning = 'Never share this code. CrimFig staff will never ask for it. If you are not signing in, someone knows your password: change it right away.';
    return { subject: 'Your CrimFig sign-in code',
      textContent: `Your code is ${code}\n\nUse it to finish signing in to CrimFig. ${use}\n\n${warning}`,
      htmlContent: `<div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
        <h2 style="font-weight:700;">Finish signing in</h2>
        <p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:24px 0;">${code}</p>
        <p>${use}</p><p>${warning}</p></div>` };
  }

  /** Same content for every address. Returns false when it should be tried again. */
  async sendSecurityNotice(recipients: readonly string[], kind: NoticeKind, detail: Record<string, unknown>, at: Date): Promise<boolean> {
    if (!recipients.length || !this.client) return false;
    const message = this.buildSecurityNotice(kind, detail, at);
    try {
      await this.client.transactionalEmails.sendTransacEmail({ sender: { name: config.EMAIL.FROM_NAME, email: config.EMAIL.FROM },
        to: recipients.map(email => ({ email })), ...message });
      return true;
    } catch { this.logger.warn('Security email was not accepted; it will be tried again', { kind }); return false; }
  }
  /** Sent only to the address on the account. The page behind the link asks again before anything changes. */
  async sendDeletionLink(to: { email: string }, token: string): Promise<boolean> {
    const url = `${config.APP.AUTH_WEB_URL}/delete-account?token=${encodeURIComponent(token)}`, subject = 'Confirm that you want to delete your account';
    const body = 'We received a request to delete your CrimFig account. Open this link to confirm that it came from you. The link works for 7 days.', ignore = 'If you did not ask for this, ignore this email. Your account stays open.';
    return this.send({ to, subject, textContent: [body, url, ignore].join('\n\n'),
      htmlContent: `<div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;"><h2 style="font-weight:700;">${escapeHtml(subject)}</h2><p>${escapeHtml(body)}</p><p><a style="color:#A80F32;font-weight:600;" href="${escapeHtml(url)}">Confirm the request</a></p><p>${escapeHtml(ignore)}</p></div>` });
  }
  private buildSecurityNotice(kind: NoticeKind, detail: Record<string, unknown>, at: Date) {
    const { subject, body, ignore, link, code } = securityNoticeText(kind, detail);
    const url = link && new URL(link.path, link.site === 'auth' ? config.APP.AUTH_WEB_URL : config.APP.ADS_WEB_URL).href;
    const when = `Time: ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const lines = [body, when, ...(ignore ? [ignore] : [])];
    return { subject: `${config.NODE_ENV === 'production' ? '' : '[Test] '}${subject}`, textContent: [...lines, ...(code ? [`Stack trace:\n${code}`] : []), ...(link ? [`${link.label}: ${url}`] : [])].join('\n\n'),
      htmlContent: `<div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;">
        <h2 style="font-weight:700;">${escapeHtml(subject)}</h2>${lines.map(line => `<p>${escapeHtml(line)}</p>`).join('')}${
        code ? `<p>Stack trace:</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;">${escapeHtml(code)}</pre>` : ''}${
        link ? `<p><a style="color:#A80F32;font-weight:600;" href="${escapeHtml(url!)}">${escapeHtml(link.label)}</a></p>` : ''}</div>` };
  }

  async sendWelcomeEmail(to: { email: string }): Promise<void> {
    await this.send({ to, ...this.buildWelcomeEmail() });
  }

  private buildWelcomeEmail() {
    const campaignsUrl = new URL('/campaigns', config.APP.ADS_WEB_URL).href;
    const promoterUrl = new URL('/publisher', config.APP.ADS_WEB_URL).href;
    const supportUrl = new URL('/support', config.APP.AUTH_WEB_URL).href;
    const intro = 'Your email is verified and you’re ready to get started. We’re glad you’re here!';
    const sections = [
      {
        title: 'Advertisers',
        description: 'Create ad campaigns, set your budget, and track how your ads perform.',
        link: 'Go to Campaigns',
        url: campaignsUrl,
      },
      {
        title: 'Publishers',
        description: 'Add your website, set up ad slots, and earn from eligible ad activity.',
        link: 'Open Publisher Hub',
        url: promoterUrl,
      },
      {
        title: 'Help & Support',
        description: 'Have a question or need a hand? Sign in to submit a support request or follow up on one.',
        link: 'Open Help & Support',
        url: supportUrl,
      },
    ];

    return {
      subject: 'Welcome to CrimFig!',
      htmlContent: `
        <div style="font-family:'Poppins',Arial,sans-serif;max-width:560px;margin:0 auto;color:#171B2A;padding:24px;line-height:1.6;">
          <h2 style="margin-top:0;">Welcome to CrimFig!</h2>
          <p>Hi there,</p>
          <p>${intro}</p>
          ${sections.map(({ title, description, link, url }) => `
            <h3 style="margin:24px 0 4px;">${escapeHtml(title)}</h3>
            <p style="margin:0 0 6px;">${description}</p>
            <a style="color:#A80F32;font-weight:600;" href="${escapeHtml(url)}">${escapeHtml(link)}</a>
          `).join('')}
          <p style="margin-top:28px;">See you on CrimFig,<br>The CrimFig team</p>
        </div>
      `,
      textContent: [
        'Hi there,',
        intro,
        ...sections.map(({ title, description, link, url }) => `${title}\n${description}\n${link}: ${url}`),
        'See you on CrimFig,\nThe CrimFig team',
      ].join('\n\n'),
    };
  }

  buildSupportEmailContent(kind: string, ticket: { id: string; ticket_number: string }) {
    const list = kind === 'staff' ? '/admin/support' : '/support';
    const target = new URL(`${list}/${encodeURIComponent(ticket.id)}`, config.APP.AUTH_WEB_URL);
    const text = kind === 'ack'
      ? `We received request ${ticket.ticket_number}. Sign in to view your request: ${target.href} — or email support@crimfig.com.`
      : kind === 'reply'
        ? `There is a new reply to request ${ticket.ticket_number}. Sign in to read it: ${target.href} — or email support@crimfig.com.`
        : `A support request ${ticket.ticket_number} needs attention. Sign in to review it: ${target.href}`;
    return { subject: `CrimFig Support ${ticket.ticket_number}`, textContent: text };
  }

  listTemplatePreviews() {
    const ticket = { id: 'sample-ticket', ticket_number: 'CF-EXAMPLE' };
    const error = {
      environment: 'production',
      service: 'auth',
      httpMethod: 'GET',
      normalizedRoute: '/api/v1/example',
      statusCode: 500,
      errorCategory: 'InternalError',
      safeSummary: 'An example request returned an internal error.',
      requestId: 'sample-request',
      occurrenceCount: 1,
      windowStartedAt: '2026-01-01T10:00:00Z',
      windowEndsAt: '2026-01-01T10:05:00Z',
      railwayLogUrl: 'https://example.invalid/logs',
      monitorUrl: 'https://example.invalid/monitor',
    };
    return [
      { id: 'welcome', name: 'Welcome email', ...this.buildWelcomeEmail() },
      { id: 'verification', name: 'Email verification', ...this.buildVerificationEmail('Alex', 'sample-token') },
      { id: 'password-reset', name: 'Password reset', ...this.buildPasswordResetEmail('Alex', 'sample-token') },
      {
        id: 'org-invite', name: 'Organisation invitation', ...this.buildOrgInviteEmail('Alex', {
          orgName: 'Example Studio', inviterName: 'Sam', role: 'MEMBER', inviteToken: 'sample-token',
        })
      },
      { id: 'withdrawal-code', name: 'Withdrawal code', ...this.buildWithdrawalCode({ code: '000000', amountUsdCents: 2500, bankName: 'Example Bank', accountEnding: '0000' }) },
      { id: 'sign-in-code', name: 'Staff sign-in code', ...this.buildSignInCode({ code: '000000', minutes: 10 }) },
      { id: 'security-notice', name: 'Security notice', ...this.buildSecurityNotice('password_changed', {}, new Date('2026-01-01T10:00:00Z')) },
      { id: 'review-request', name: 'Review request', ...this.buildSecurityNotice('review_requested', { submissionId: '00000000-0000-4000-8000-000000000000', title: 'Example campaign', newAds: 0 }, new Date('2026-01-01T10:00:00Z')) },
      { id: 'review-result', name: 'Review result', ...this.buildSecurityNotice('campaign_rejected', { campaignId: '00000000-0000-4000-8000-000000000000', title: 'Example campaign', reason: 'There is a problem with the link people open.' }, new Date('2026-01-01T10:00:00Z')) },
      { id: 'support-ack', name: 'Support request received', ...this.buildSupportEmailContent('ack', ticket) },
      { id: 'support-reply', name: 'Support reply', ...this.buildSupportEmailContent('reply', ticket) },
      { id: 'support-staff', name: 'Staff support notification', ...this.buildSupportEmailContent('staff', ticket) },
      { id: 'error-alert', name: 'Platform error alert', ...this.buildErrorAlertEmailContent({ ...error, kind: 'initial' }) },
      {
        id: 'error-summary', name: 'Platform error summary', ...this.buildErrorAlertEmailContent({
          ...error, kind: 'window_summary', occurrenceCount: 5,
        })
      },
    ];
  }

  /**
   * Builds a sanitized, HTML-escaped CrimFig Error Alert card email subject, HTML body, and text body.
   * Never includes raw stack traces, request bodies, query values, headers, cookies, or secrets.
   */
  buildErrorAlertEmailContent(input: ErrorAlertCardTemplateInput): {
    subject: string;
    htmlContent: string;
    textContent: string;
  } {
    const envBadge = escapeHtml(input.environment.toUpperCase());
    const service = escapeHtml(input.service);
    const method = escapeHtml(input.httpMethod.toUpperCase());
    const route = escapeHtml(input.normalizedRoute);
    const status = Number(input.statusCode);
    const category = escapeHtml(input.errorCategory);
    const summary = escapeHtml(sanitizeMonitorString(input.safeSummary, 240));
    const requestId = escapeHtml(input.requestId);
    const correlationId = escapeHtml(input.correlationId || input.requestId);
    const count = Math.max(1, Number(input.occurrenceCount) || 1);
    const windowStartIso = new Date(input.windowStartedAt).toISOString();
    const windowEndIso = new Date(input.windowEndsAt).toISOString();
    const logUrl = escapeHtml(input.railwayLogUrl);
    const monitorUrl = escapeHtml(input.monitorUrl);

    const subjectPrefix =
      input.kind === 'window_summary'
        ? `[CrimFig ${input.environment.toUpperCase()} Summary • ${count}x]`
        : `[CrimFig ${input.environment.toUpperCase()} Alert]`;
    const subject = `${subjectPrefix} ${input.service} ${status} ${input.httpMethod.toUpperCase()} ${input.normalizedRoute} (${input.errorCategory})`.slice(
      0,
      240,
    );

    const htmlContent = `
      <div style="font-family:'Poppins',Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:12px;overflow:hidden;color:#171B2A;">
        <div style="background:#171B2A;color:#FFFFFF;padding:20px 24px;border-bottom:3px solid #D4143A;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#F87171;margin-bottom:4px;">
            CrimFig Platform Error Monitor • ${envBadge}
          </div>
          <h2 style="margin:0;font-size:18px;font-weight:700;color:#FFFFFF;">
            ${input.kind === 'window_summary' ? `Suppressed Error Window Summary (${count} occurrences)` : `Service Error Detected: HTTP ${status}`}
          </h2>
        </div>
        <div style="padding:24px;">
          <p style="margin:0 0 16px 0;font-size:14px;color:#374151;line-height:1.5;">
            ${summary}
          </p>
          <table style="width:100%;border-collapse:collapse;background:#F5F6F8;border-radius:8px;padding:12px;font-size:13px;">
            <tbody>
              <tr>
                <td style="padding:8px 12px;font-weight:600;color:#4B5563;width:38%;">Service &amp; Environment</td>
                <td style="padding:8px 12px;color:#171B2A;font-family:monospace;">${service} (${envBadge})</td>
              </tr>
              <tr>
                <td style="padding:8px 12px;font-weight:600;color:#4B5563;">Endpoint</td>
                <td style="padding:8px 12px;color:#171B2A;font-family:monospace;">${method} ${route}</td>
              </tr>
              <tr>
                <td style="padding:8px 12px;font-weight:600;color:#4B5563;">HTTP Status &amp; Category</td>
                <td style="padding:8px 12px;color:#D4143A;font-weight:700;font-family:monospace;">${status} • ${category}</td>
              </tr>
              <tr>
                <td style="padding:8px 12px;font-weight:600;color:#4B5563;">Request / Correlation ID</td>
                <td style="padding:8px 12px;color:#171B2A;font-family:monospace;">${requestId}${correlationId !== requestId ? ` (corr: ${correlationId})` : ''}</td>
              </tr>
              <tr>
                <td style="padding:8px 12px;font-weight:600;color:#4B5563;">Window Count</td>
                <td style="padding:8px 12px;color:#171B2A;">${count} occurrence${count === 1 ? '' : 's'} (${escapeHtml(windowStartIso)} → ${escapeHtml(windowEndIso)})</td>
              </tr>
            </tbody>
          </table>
          <div style="margin-top:24px;display:flex;gap:12px;flex-wrap:wrap;">
            <a href="${monitorUrl}" style="background:#D4143A;color:#FFFFFF;padding:12px 20px;border-radius:8px;text-decoration:none;font-size:13px;font-weight:600;display:inline-block;margin-right:10px;">
              Open Auth Error Monitor
            </a>
            <a href="${logUrl}" style="background:#171B2A;color:#FFFFFF;padding:12px 20px;border-radius:8px;text-decoration:none;font-size:13px;font-weight:600;display:inline-block;">
              Inspect Railway Logs
            </a>
          </div>
          <hr style="border:none;border-top:1px solid #E5E7EB;margin:24px 0 12px 0;">
          <p style="margin:0;color:#6B7280;font-size:11px;line-height:1.4;">
            Payloads, headers, cookies, query values, and stack traces are redacted by policy. Duplicate alerts for this fingerprint are suppressed within the active window.
          </p>
        </div>
      </div>
    `.trim();

    const textContent = [
      `${subjectPrefix} ${input.service} (${input.environment})`,
      `Summary: ${sanitizeMonitorString(input.safeSummary, 240)}`,
      `Endpoint: ${input.httpMethod.toUpperCase()} ${input.normalizedRoute}`,
      `Status / Category: ${status} (${input.errorCategory})`,
      `Request ID: ${input.requestId}`,
      `Occurrences in window: ${count} (${windowStartIso} -> ${windowEndIso})`,
      `Error Monitor: ${input.monitorUrl}`,
      `Railway Logs: ${input.railwayLogUrl}`,
    ].join('\n');

    return { subject, htmlContent, textContent };
  }

  /**
   * Sends an error monitor alert email and returns an explicit provider acceptance result
   * rather than swallowing errors and returning void.
   * Never logs or re-triggers error monitor alerts on failure (preventing recursive alert loops).
   */
  async sendErrorAlertEmail(params: {
    recipients: readonly string[];
    subject: string;
    htmlContent: string;
    textContent?: string;
  }): Promise<ErrorAlertEmailDeliveryResult> {
    if (!params.recipients || params.recipients.length === 0) {
      return { accepted: false, error: 'NO_RECIPIENTS_CONFIGURED' };
    }
    if (!this.client) {
      return { accepted: false, error: 'BREVO_CLIENT_NOT_INITIALIZED' };
    }

    try {
      const response = await this.client.transactionalEmails.sendTransacEmail({
        sender: { name: config.EMAIL.FROM_NAME, email: config.EMAIL.FROM },
        to: params.recipients.map((email) => ({ email })),
        subject: params.subject,
        htmlContent: params.htmlContent,
        textContent: params.textContent ?? params.subject,
      });
      const messageId =
        response && typeof response === 'object' && 'messageId' in (response as any)
          ? String((response as any).messageId)
          : (response as any)?.body?.messageId
            ? String((response as any).body.messageId)
            : undefined;
      return {
        accepted: true,
        providerMessageId: messageId,
      };
    } catch (err: unknown) {
      const safeError = sanitizeMonitorString(
        err instanceof Error ? err.message : String(err ?? 'Brevo send failed'),
        180,
      );
      this.logger.warn('Error alert email delivery failed via Brevo', {
        reason: safeError,
      });
      return {
        accepted: false,
        error: safeError || 'BREVO_DELIVERY_FAILED',
      };
    }
  }
}

