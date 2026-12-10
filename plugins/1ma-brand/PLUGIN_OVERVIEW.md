The 1ma brand instead of bb inside the app window.

## What it does

- The window title reads "1ma" instead of "bb" on the home page and in the
  title suffixes of plugin pages.
- The browser tab's favicon is a pixel figure on a black tile. It keeps the
  favicon colour chosen in bb and the red unread dot.
- The same figure is the app icon wherever bb installs as an app: the PWA
  manifest and the apple-touch-icon. The installed web app is called 1ma.
- The "1ma" logo in the onboarding header, where bb shows its logo and name.
- The figure instead of the bb logo in small spots: the Updates section and
  bb's skills.

## How it works

A trusted bb content script watches the title, the favicon, manifest and
apple-touch-icon links and the images with the bb logo, and replaces them with
1ma's assets. The plugin serves the assets and the manifest itself, at
`/api/v1/plugins/1ma-brand/http/<file>`, without authentication: the browser
requests them without bb's headers. Turning the plugin off brings bb's look
back.

## What it does not change

- The bb Desktop app's icon and name in the Dock and the menu: bb Desktop
  takes them from its app bundle. 1ma Desktop, 1ma's own shell, changes those.
- Onboarding texts and service lines such as "bb is restarting".
- The bb logo on the author avatar of official bb plugins (that is
  authorship), the `bb` CLI name, the getbb.app domains and the names of the
  bb connect and bb cloud services.
