# Obsidian ❤️ Immich

This is a fork of [obsidian-immich](https://github.com/Talal-A/obsidian-immich) with extended functionality. The original plugin inserts images from a single shared Immich album. This fork adds full-library browsing, date filtering, and a code block embed mode that keeps credentials out of your notes, on top of everything the original does (keychain storage, smart search, downloading into the vault).

## Changes from the original

- **Full library access**: Leave the album ID empty to browse every asset in your Immich library. Set an album ID to restrict browsing to one album, as in the original.
- **Album share key optional**: Without one, image URLs are authenticated with the API key (`?apiKey=...`), which works well for local instances. With an album ID and a share key both set, the share key is used, as in the original.
- **Date range filter**: Optional from/to date pickers narrow results by capture date.
- **Code block embed mode**: Links can be inserted as `immich` code blocks that store only the asset ID. The URL and key are resolved from plugin settings at render time, so they are never written to your notes.
- **Slider**: Several assets inserted together as a code block render as a slider.
- **Open in Immich**: A hover icon on each rendered code block embed opens the asset in your Immich instance.
- **Private network access on desktop**: Requests go through Node's HTTP stack on desktop, which is not subject to Chromium's private network restrictions; mobile falls back to Obsidian's `requestUrl`.
- **macOS note**: macOS requires explicit Local Network permission for apps accessing private IPs. If the plugin cannot connect, go to System Settings > Privacy & Security > Local Network and enable Obsidian.

## Features

- Browse your library, or a single album, in a masonry grid that keeps each photo's own aspect ratio.
- Filter instantly by filename, place, or date, or by a capture date range; press Enter to run Immich's smart (content-based) search.
- Select any number of photos or videos and insert them together, in the order you picked them.
- Insert them as an `immich` code block, as full URLs, or **download a copy into the vault** so notes keep working if the Immich server goes away.

## Prerequisites

A working self-hosted [Immich](https://github.com/immich-app/immich) instance. The instance does not need to be remotely accessible.

Immich v3 and later are supported, as are older releases that still return an album's assets inline.

Obsidian 1.11.4 or later is required, since the plugin stores credentials using Obsidian's keychain (SecretStorage) API.

## Setup

**Immich**

1. Generate an API key: `https://your-immich-url/user-settings?isOpen=api-keys`
    - The permissions used are `server.about`, `album.read`, `asset.read` and `asset.view`, plus `asset.download` to download into the vault without an album share key. Future updates may change this.
    - `asset.read` is required because Immich v3 removed the asset list from the album endpoint; the plugin lists assets via the search API.
2. Optionally, to restrict the plugin to one album:
    1. Create an album, e.g. named `obsidian`, holding the images you want to use in Obsidian.
    2. Visit it in the Immich web UI and note the UUID: `https://your-immich-url/albums/{UUID}`.
    3. Optionally turn on link sharing for it (no password, show metadata, allow download, no upload, never expire) and note the key from the share URL: `https://your-immich-url/share/{KEY}`.

**Obsidian**

1. Install the plugin.
2. Fill in the settings:
   - **Immich URL**: full URL to your Immich instance, without a trailing slash.
   - **Immich API key**: click "Link", then add the key from the Immich step above as a keychain entry.
   - **Album ID** (optional): leave empty to browse your full library, or enter an album UUID to restrict browsing to that album.
   - **Album share key** (optional, only used with an album ID): click "Link", then add the share key as a keychain entry.
   - **Insert photos as**: a link back to Immich, or a copy downloaded into the vault.
   - **Link format**: *Code block* (recommended) or *Full URL* (see below).
3. Click "Test connection" to verify.

"Test connection" checks the credentials in the order they are needed — the URL and API key first, then the album ID, then the share key against a real asset — and reports each result as a notice that names the setting at fault.

### Upgrading from an older version

Earlier versions kept the API key (and album share key) as plaintext in the vault's `data.json`. They keep working after the update, but the plugin's settings tab shows a "Move to keychain" button that creates the keychain entries and deletes the plaintext copies. Nothing is moved until you press it.

The plaintext values may still exist in backups, in vault sync history, or in your `.obsidian` folder's git history. If your Immich instance is publicly reachable, consider rotating the API key after migrating.

The old *Insert mode* setting (code block / full URL) is now *Link format*; your choice carries over.

## Usage

1. Open a note in editor view.
2. Open the command palette (`ctrl/cmd+p`).
3. Run **Insert from Immich**.

In the picker:
- **Type** to filter instantly by filename, place, or date. Several words narrow the results rather than widening them. Without an album, this filters the items loaded so far; more are loaded as you scroll.
- **From / To** narrow the results to a capture date range.
- **Enter** runs Immich's smart search, which matches on what a photo shows rather than what it is called - so "sunset over water" works even when nothing is named that. This requires machine learning to be enabled on your Immich server.
- **Escape** clears the search; **Cmd/Ctrl+Enter** inserts the current selection.
- Click a photo to select it, then press Insert. Photos are inserted in the order you selected them. Double-click a photo to insert it (with anything already selected) straight away.

## Link formats

### Code block (recommended)

Links are stored as a fenced code block containing only the asset ID and type:

````markdown
```immich
3e4f5a6b-... IMAGE
9c8d7e2f-... VIDEO
```
````

The plugin renders these at read time using the URL and key from settings, so no credential is written to your notes. A single entry renders as a plain image or video; several entries render as a slider. Hovering over a rendered embed reveals an icon that opens the asset in Immich.

### Full URL

Links are stored as standard markdown embeds:

```markdown
![](<https://your-immich-url/api/assets/{id}/thumbnail?size=preview&key=SHARE_KEY>)
```

This works in any markdown renderer, but the credential ends up in the note: the album share key when an album and share key are configured, otherwise the API key.

**Read this before sharing or publishing a note that contains a full URL.** A share key grants read access to the **entire** shared album, and an API key to whatever its permissions allow — not just the one image it appears next to:

- **Publishing a note publishes the key.** Obsidian Publish, a blog export, a public repository — anyone who reads the page can extract it.
- **Syncing your vault to git stores the key in history**, permanently. Rotating the key afterwards does not remove it from past commits.

Prefer code blocks, keep your Immich instance off the public internet if you can, and rotate the key if a note containing it has been published.

### Converting between formats

Two commands convert the current note in either direction:

- **Convert note: Immich URLs to code blocks**
- **Convert note: Immich code blocks to URLs**

## Downloading into the vault

Switch **Insert photos as** to "A copy downloaded into the vault" in the settings, or use the Link/Download toggle in the picker's footer to override it for a single insert.

Files land in your configured attachment folder, named `immich-<id>-<original name>`. The id lets the plugin notice it has already downloaded a photo and link the existing copy rather than fetching it again.

**Downloaded size** picks which rendition Immich serves:

| Size | Notes |
|---|---|
| Original | As uploaded. With a share key, requires the share link to allow downloads. Often HEIC from phones. |
| Large | With a share key, requires the share link to allow downloads. |
| Medium | Default. Rendered by Immich, always displayable, ~1-2 MB. |
| Small | Thumbnail-sized. |

Medium and Small are rendered by Immich as JPEG or WebP, so they always display in Obsidian. **Originals from phones are usually HEIC, which Obsidian cannot show** - with "Fall back to a rendered image" on (the default), the plugin notices and downloads Immich's rendered version instead. With it off, the file is saved as-is and inserted as a link rather than a broken embed.

**Shrink images after downloading** re-compresses images inside Obsidian to a maximum edge length and JPEG quality. This strips EXIF metadata, including dates and location - which also means that data does not end up in your vault. GIFs and SVGs are never re-encoded.

Videos are never downloaded silently: if your selection includes any, the plugin asks whether to download or link them, since videos are large and cannot be shrunk.

## Credential storage

Your API key and album share key are stored in Obsidian's keychain, which encrypts them at rest using your operating system's credential store (macOS Keychain, Windows DPAPI, or a Linux secret store such as gnome-keyring). Only the name of the keychain entry is written to the vault's `data.json`. You can review and revoke them under **Settings → Keychain**.

## Refresh album cache

With an album configured, the picker caches the album's assets the first time it opens. If new images or changes are not showing up, run **Refresh album cache** or press Refresh in the picker. Without an album, the library is loaded page by page on every open, so there is nothing to refresh.
