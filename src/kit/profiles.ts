// Reference profile. Domain data lives here, never in the core bridge.
import type { Profile } from "./types";

export const CPANEL_PROFILE: Profile = {
  name: "cpanel",
  version: "0.1.0",
  hosts: ["*.shared.spaceship.host:2083"],
  session: {
    pattern: "cpsess\\d+",
    queryKeys: ["post_login"],
    loginMarkers: ["cPanel Login", "Login", "Sign In"],
    probePath: "/",
  },
  sensitiveKeys: ["password", "passwd", "token", "secret", "api_key", "session", "post_login"],
  tools: [
    { name: "ftp accounts", category: "FTP Accounts", interface: "extension_page", status: "experimental" },
    { name: "ftp access control", category: "FTP Access Control", interface: "extension_page", status: "experimental" },
    { name: "file manager", category: "File Manager", interface: "extension_page", status: "unsupported" },
    { name: "backup", category: "Backup", interface: "extension_page", status: "unsupported" },
    { name: "phpMyAdmin", category: "Databases", interface: "extension_page", status: "unsupported" },
    { name: "domains", category: "Domains", interface: "allowed_uapi", status: "blocked_by_host_policy" },
    { name: "ssl tls", category: "Security", interface: "local_network", status: "experimental" },
    { name: "resource usage", category: "Metrics", interface: "extension_page", status: "unsupported" },
    { name: "softaculous", category: "Software", interface: "extension_page", status: "unsupported" },
    { name: "cron jobs", category: "Advanced", interface: "unsupported", status: "unsupported" },
  ],
  selectors: {
    toolContainer: "#features-body",
    toolLink: "a[href]",
    categoryTitle: "h3, h2",
    loginForm: "form[action*='login']",
    tableRows: "table tbody tr",
  },
  sideEffects: {
    confirmPatterns: ["delete", "remove", "submit", "create", "change password", "restore"],
    neverAutoRetry: true,
  },
};
