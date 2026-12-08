/**
 * Legal Routes (/privacy, /terms)
 *
 * Public, unauthenticated HTML pages required for Google Auth Platform
 * publishing and user transparency. Rendered dynamically from server config
 * so the brand name (BRAND_NAME) and optional contact email (SUPPORT_EMAIL)
 * stay in sync without hardcoding personal addresses in the repo.
 */

const express = require('express');
const config = require('../config');

const router = express.Router();

const LAST_UPDATED = 'December 7, 2026';

/**
 * Escape text for safe HTML interpolation.
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render contact guidance using SUPPORT_EMAIL when configured, or a neutral
 * fallback when omitted.
 * @param {string} brand
 * @param {string} supportEmail
 * @returns {string} HTML fragment
 */
function renderContactText(brand, supportEmail) {
  const safeBrand = escapeHtml(brand);
  const trimmed = String(supportEmail || '').trim();
  if (trimmed) {
    const safeEmail = escapeHtml(trimmed);
    const mailtoHref = `mailto:${encodeURIComponent(trimmed).replace(/%40/g, '@')}`;
    return `at <a href="${mailtoHref}">${safeEmail}</a>`;
  }
  return `via the support email listed on the ${safeBrand} Google sign-in consent screen`;
}

/**
 * Shared standalone HTML shell for legal documents.
 * @param {{ title: string, activePath: '/privacy' | '/terms', brand: string, bodyHtml: string }} opts
 * @returns {string}
 */
function renderLegalShell({ title, activePath, brand, bodyHtml }) {
  const safeBrand = escapeHtml(brand);
  const safeTitle = escapeHtml(title);
  const privacyCurrent = activePath === '/privacy' ? ' aria-current="page"' : '';
  const termsCurrent = activePath === '/terms' ? ' aria-current="page"' : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light dark">
    <title>${safeTitle} — ${safeBrand}</title>
    <link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">
    <link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,400..600&display=swap">
    <link rel="stylesheet" href="/styles/legal.css">
</head>
<body>
    <header class="legal-header">
        <div class="legal-header-inner">
            <a class="legal-brand" href="/">${safeBrand}</a>
            <nav class="legal-nav" aria-label="Legal navigation">
                <a href="/privacy"${privacyCurrent}>Privacy Policy</a>
                <a href="/terms"${termsCurrent}>Terms of Service</a>
                <a href="/">Back to app</a>
            </nav>
        </div>
    </header>

    <main class="legal-main">
        <article class="legal-article">
            ${bodyHtml}
        </article>
    </main>

    <footer class="legal-footer">
        <div class="legal-footer-links">
            <span>${safeBrand}</span>
            <span aria-hidden="true">·</span>
            <a href="/privacy">Privacy Policy</a>
            <span aria-hidden="true">·</span>
            <a href="/terms">Terms of Service</a>
            <span aria-hidden="true">·</span>
            <a href="/">Home</a>
        </div>
    </footer>
</body>
</html>
`;
}

/**
 * Render the Privacy Policy HTML page.
 * @param {{ brand?: string, supportEmail?: string }} [opts]
 * @returns {string}
 */
function renderPrivacyPage({ brand = config.brand, supportEmail = config.supportEmail } = {}) {
  const safeBrand = escapeHtml(brand);
  const contactHtml = renderContactText(brand, supportEmail);

  const bodyHtml = `
            <h1 class="legal-title">Privacy Policy</h1>
            <p class="legal-meta">Last updated: ${LAST_UPDATED}</p>

            <p>${safeBrand} is a personal AI chat and writing workspace that syncs your conversations, personas, and workspaces across devices, with project and conversation files backed by your own Google Drive. This Privacy Policy explains what information ${safeBrand} accesses, how it is used and stored, and the controls you have over your data.</p>

            <h2>1. Information We Access and Store</h2>
            <h3>Google Account Information</h3>
            <p>When you sign in with Google, ${safeBrand} requests the <code>openid</code>, <code>email</code>, and <code>profile</code> scopes to retrieve:</p>
            <ul>
                <li>Your Google account identifier, email address, and display name, used to identify your account, enforce access controls, and maintain your signed-in session.</li>
                <li>Google OAuth access and refresh tokens, stored encrypted at rest so ${safeBrand} can sync files with your Google Drive on your behalf.</li>
            </ul>

            <h3>Google Drive Files (Limited Scope)</h3>
            <p>${safeBrand} requests only the <code>https://www.googleapis.com/auth/drive.file</code> scope. This restricts access strictly to folders and files created or opened by ${safeBrand} (inside a dedicated <code>${safeBrand}</code> folder in your Google Drive). ${safeBrand} cannot read, list, modify, or delete any other files in your Google Drive.</p>

            <h3>Workspace Content and Settings</h3>
            <p>To provide the application across devices, ${safeBrand} stores the data you create in the app on its server, including personas (and uploaded avatar/expression images), prompt presets, workspaces, project instructions, conversations, messages, scratchpads, file revision history, token usage summaries, optional user profile notes, and preferences.</p>

            <h3>Third-Party AI Provider API Keys</h3>
            <p>${safeBrand} uses a bring-your-own-key model. If you add API keys for third-party AI providers (such as Anthropic, Google Gemini, or OpenAI), those keys are encrypted at rest on the server and used solely to send chat requests on your behalf to the provider you choose.</p>

            <h2>2. How We Use Your Information</h2>
            <ul>
                <li><strong>Authentication and access control:</strong> verify your identity and check whether your Google account is authorized to access ${safeBrand}. While ${safeBrand} is in private access, sign-in is restricted to allowlisted accounts; if an unapproved account attempts to sign in, no user record or tokens are saved and the granted Google token is immediately revoked.</li>
                <li><strong>Core application features:</strong> store and sync your chats, personas, and workspaces, and create, read, edit, or organize your ${safeBrand}-managed files in Google Drive when you or your active AI tools act on them.</li>
                <li><strong>Generating AI responses:</strong> transmit your conversation messages, persona instructions, and selected project/file context to the AI provider whose API key you configured.</li>
                <li><strong>Operational reliability:</strong> keep minimal server error and request logs to diagnose issues. API keys, OAuth tokens, and private chat contents are not written to logs.</li>
            </ul>

            <div class="legal-callout">
                <p><strong>Google API Services User Data Policy:</strong> ${safeBrand}'s use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener noreferrer">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
            </div>

            <h2>3. Data Sharing and Third Parties</h2>
            <p>${safeBrand} does <strong>not</strong> sell, rent, or trade your personal information or Google user data, does not display third-party ads, and does not use your Google Drive files or conversations to train AI models.</p>
            <p>Data is shared only with third-party services necessary to operate features you actively use:</p>
            <ul>
                <li><strong>Google:</strong> for OAuth 2.0 authentication and storing your app-created files in your Google Drive.</li>
                <li><strong>Your chosen AI providers (e.g., Anthropic, Google Gemini):</strong> when you send a chat message, the prompt context for that request is sent to the provider using your own API key and is governed by that provider's API terms and privacy policy.</li>
                <li><strong>Infrastructure hosting:</strong> the ${safeBrand} web server, database, and uploaded avatar images are hosted on Railway.</li>
            </ul>

            <h2>4. Cookies and Sessions</h2>
            <p>${safeBrand} uses only strictly necessary first-party cookies: an <code>httpOnly</code> session cookie (<code>token</code>) to keep you signed in, and a short-lived CSRF protection cookie (<code>oauth_state</code>) during the Google sign-in redirect. ${safeBrand} does not use analytics, advertising, or cross-site tracking cookies.</p>

            <h2>5. Data Security</h2>
            <p>All traffic is served over HTTPS in production. Sensitive credentials stored by ${safeBrand} — including your Google OAuth tokens and AI provider API keys — are encrypted at rest using authenticated encryption (AES-256-GCM). Access to all user data is scoped strictly to your authenticated account.</p>

            <h2>6. Data Retention, Revocation, and Deletion</h2>
            <ul>
                <li><strong>Revoke Google access:</strong> you can revoke ${safeBrand}'s access to your Google account and Google Drive at any time from your <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener noreferrer">Google Account permissions</a> page.</li>
                <li><strong>Manage or delete content:</strong> you can delete conversations, personas, workspaces, projects, and saved API keys directly within ${safeBrand}, and delete your Drive-backed files directly in Google Drive.</li>
                <li><strong>Full account deletion:</strong> to request deletion of your ${safeBrand} account record and all server-stored data, contact us ${contactHtml}.</li>
            </ul>

            <h2>7. Changes to This Policy</h2>
            <p>This Privacy Policy may be updated as ${safeBrand} evolves. Material changes will be reflected by updating the "Last updated" date at the top of this page.</p>

            <h2>8. Contact</h2>
            <p>If you have questions about this Privacy Policy or your data, you can reach us ${contactHtml}.</p>
  `.trim();

  return renderLegalShell({
    title: 'Privacy Policy',
    activePath: '/privacy',
    brand,
    bodyHtml,
  });
}

/**
 * Render the Terms of Service HTML page.
 * @param {{ brand?: string, supportEmail?: string }} [opts]
 * @returns {string}
 */
function renderTermsPage({ brand = config.brand, supportEmail = config.supportEmail } = {}) {
  const safeBrand = escapeHtml(brand);
  const contactHtml = renderContactText(brand, supportEmail);

  const bodyHtml = `
            <h1 class="legal-title">Terms of Service</h1>
            <p class="legal-meta">Last updated: ${LAST_UPDATED}</p>

            <p>By accessing or using ${safeBrand}, you agree to these Terms of Service. Please read them carefully alongside our <a href="/privacy">Privacy Policy</a>.</p>

            <h2>1. Description of Service</h2>
            <p>${safeBrand} is a personal, web-based AI conversation and writing workspace. It connects to your Google account for sign-in and stores workspace and conversation files in your Google Drive, while proxying chat requests to third-party AI model providers using API keys you supply.</p>

            <h2>2. Eligibility and Private Access</h2>
            <p>${safeBrand} is currently operated as a private application with access limited to authorized Google accounts. Access may be granted, modified, or revoked at the operator's discretion, and you may stop using ${safeBrand} at any time.</p>

            <h2>3. Your Account and API Keys</h2>
            <ul>
                <li>You are responsible for maintaining the security of your Google account and any third-party AI provider API keys you configure in ${safeBrand}.</li>
                <li>${safeBrand} does not provide or bill for third-party AI model usage. Any charges, rate limits, or terms imposed by providers such as Anthropic, Google, or OpenAI are solely between you and those providers.</li>
            </ul>

            <h2>4. Your Content and Google Drive Files</h2>
            <p>You retain full ownership of all prompts, personas, conversations, images, and files you create or upload in ${safeBrand}. You grant ${safeBrand} only the limited permission needed to store, display, back up to your Google Drive, and transmit your content to your selected AI providers in order to operate the app for you.</p>

            <h2>5. AI-Generated Output</h2>
            <p>Responses generated by third-party AI models may be inaccurate, incomplete, or unexpected. You are responsible for reviewing AI outputs before relying on them for important decisions, code, or published work.</p>

            <h2>6. Acceptable Use</h2>
            <p>You agree not to use ${safeBrand} to violate applicable laws, attempt to bypass authentication or allowlist controls, interfere with the service's availability, or violate the usage policies of the AI providers you connect.</p>

            <h2>7. Availability and Disclaimers</h2>
            <p>${safeBrand} is provided on an <strong>"as is"</strong> and <strong>"as available"</strong> basis without warranties of any kind, whether express or implied, including merchantability, fitness for a particular purpose, or uninterrupted availability. Because ${safeBrand} is an evolving personal project, features may change or be discontinued over time; you should keep backups of important files (your Google Drive files remain accessible directly in your Drive).</p>

            <h2>8. Limitation of Liability</h2>
            <p>To the maximum extent permitted by law, the operator of ${safeBrand} is not liable for any indirect, incidental, consequential, or special damages, loss of data, or third-party AI API charges arising from your use of the service.</p>

            <h2>9. Termination</h2>
            <p>You may stop using ${safeBrand} at any time by signing out and revoking access from your <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener noreferrer">Google Account permissions</a>. We may suspend or terminate access if these Terms are violated or if the service is discontinued.</p>

            <h2>10. Changes and Contact</h2>
            <p>These Terms may be updated from time to time; continued use of ${safeBrand} after an update constitutes acceptance of the revised Terms. Questions can be directed ${contactHtml}.</p>
  `.trim();

  return renderLegalShell({
    title: 'Terms of Service',
    activePath: '/terms',
    brand,
    bodyHtml,
  });
}

router.get('/privacy', (req, res) => {
  res.type('html').send(renderPrivacyPage());
});

router.get('/privacy.html', (req, res) => {
  res.redirect(301, '/privacy');
});

router.get('/terms', (req, res) => {
  res.type('html').send(renderTermsPage());
});

router.get('/terms.html', (req, res) => {
  res.redirect(301, '/terms');
});

router.renderPrivacyPage = renderPrivacyPage;
router.renderTermsPage = renderTermsPage;
router.escapeHtml = escapeHtml;

module.exports = router;
