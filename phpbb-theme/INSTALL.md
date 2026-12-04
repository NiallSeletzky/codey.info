# Installing the Rusty Flagon Tavern phpBB 3.3 Theme

This directory contains the **Rusty Flagon Tavern** (`rusty_flagon`) child theme for phpBB 3.3. It inherits all templates and base layout from `prosilver` and overrides the color scheme, typography, quote/code blocks, controls, and iframe framing to match [codey.info](https://codey.info/).

## 1. Deploy the theme files to phpBB

### Automatic deployment (HostArmada cPanel Git)

When you deploy via **cPanel → Git Version Control → Manage → Pull or Deploy → Deploy HEAD Commit**, `.cpanel.yml` automatically copies `phpbb-theme/rusty_flagon/` into:

```text
/home/tachosco/codey/forum/styles/rusty_flagon/
```

### Manual upload (alternative)

If you prefer to upload manually via **cPanel → File Manager** or SFTP, upload the entire `phpbb-theme/rusty_flagon/` folder so these files exist on the server:

```text
/home/tachosco/codey/forum/styles/rusty_flagon/style.cfg
/home/tachosco/codey/forum/styles/rusty_flagon/theme/stylesheet.css
/home/tachosco/codey/forum/styles/rusty_flagon/theme/rusty_flagon.css
```

> Make sure the parent style `prosilver` remains installed in `/home/tachosco/codey/forum/styles/prosilver/` (it does not need to be the default, only installed/available as the parent).

## 2. Activate in phpBB ACP

1. Log in to the phpBB Administration Control Panel (`https://codey.info/forum/adm/`).
2. Install the style:
   - Go to **ACP → Customise → Style Management → Install Styles**.
   - Find **Rusty Flagon Tavern** and click **Install style**.
3. Set it as the board default:
   - Go to **ACP → General → Board Configuration → Board settings**.
   - Set **Default style** to **Rusty Flagon Tavern**.
   - *(Recommended)* Set **Override user style** to **Yes** so guests, logged-in users, and the embedded forum view on `codey.info` always render in the tavern skin.
   - *(Optional)* Set **Main website URL** to `https://codey.info/` and **Main website text** to `⌂ Home — The Rusty Flagon` so standalone `/forum/` pages also show a Home breadcrumb link back to the portal.
   - Click **Submit**.
4. Purge the cache:
   - Go to **ACP → General**.
   - Click **Run now** next to **Purge the cache** so phpBB recompiles and serves the new stylesheet immediately.

## 3. Iframe embedding headers (HostArmada `.htaccess`)

Because `https://codey.info/` embeds `/forum/` from the **same origin** (`https://codey.info`), the server must allow same-origin framing rather than sending `X-Frame-Options: DENY`.

Verify `/home/tachosco/codey/forum/.htaccess` (or `/home/tachosco/codey/.htaccess`) does not block same-origin iframes. If needed, explicitly allow same-origin framing in `/home/tachosco/codey/forum/.htaccess`:

```apache
<IfModule mod_headers.c>
    Header always set X-Frame-Options "SAMEORIGIN"
    Header always set Content-Security-Policy "frame-ancestors 'self'"
</IfModule>
```

After updating `.htaccess` (if required), hard-refresh `https://codey.info/` and `https://codey.info/forum/` to confirm the tavern theme renders cleanly both standalone and embedded.
