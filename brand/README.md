# 1ma brand

Roles: the pixel person is the favicon and the app icon, "1ma" is the logo.

`source/` holds the originals. Do not edit them by hand:

- `app-icon.png`: the pixel person, 1254×1254, black background, 31 white
  squares.
- `logo.svg`: the "1ma" logo as outlines.

`archive/` holds the previous favicon with the "1" sign, replaced on 31.10.2026.

A script without external dependencies builds everything else from the
originals:

```sh
python3 -I scripts/brand/make-icons.py          # write the assets
python3 -I scripts/brand/make-icons.py --check  # check that they are up to date (CI)
```

| File                                                              | What it is                                                              |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `app-icon-1024.png`                                               | app icon on the macOS grid: 824 px tile on a transparent 1024 px canvas |
| `1ma.icns`                                                        | the same icon for macOS in all sizes 16–1024                            |
| `plugins/1ma-brand/assets/favicon-*.png`                          | favicon: the tile with the pixel person, 16 and 32 px                   |
| `plugins/1ma-brand/assets/app-icon-*.png`, `apple-touch-icon.png` | icons for installing as an app                                          |
| `plugins/1ma-brand/assets/icon.svg`                               | the pixel person as a vector of 31 squares; plugin and marketplace icon |
| `plugins/1ma-brand/assets/wordmark.svg`                           | the "1ma" logo                                                          |
| `marketplace/icons/1ma.svg`                                       | icon of the 1ma marketplace, a copy of `icon.svg`                       |

A new version of an original: put the file into `source/` under the same name,
run the script, check the pictures by eye and commit everything together.
