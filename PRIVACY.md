# Privacy

Last changed: 30 December 2026

Earsight turns the sound of a browser tab into captions on your own computer. It has no server, no account, no tracking and no advertising. Its developer receives nothing about you, what you watch or what was said.

## The sound and the captions

- The sound of a tab is only used after you press **Start captions**, and until you stop. It is processed in memory, never recorded and never sent anywhere.
- On YouTube and on sites you allow, Earsight also reads sound that the page's player has already downloaded, to caption it early. This too stays on your computer.
- The list of what was said is kept in the page until you close it or load it again. It is only saved if you choose **Save text** or **Save subtitles**, as a file on your computer.

## What is downloaded

- **The caption models**, once, from [Hugging Face](https://huggingface.co). As with any download, Hugging Face sees your IP address. It does not learn what you caption. See its [privacy policy](https://huggingface.co/privacy).
- **Sound files that a page plays.** On some music sites, Earsight reads parts of the same file from the same address as the page itself, to caption it early.

## What is stored on your computer

- your settings, such as language, colours and text size
- the sites for which Earsight has already asked for access, so that it does not ask again
- the caption models

Removing the extension deletes all of it.

## Permissions

| Permission | Why |
|---|---|
| `activeTab`, `scripting` | To show captions in the tab you start them in |
| `tabCapture` | To get the sound of that tab |
| `offscreen` | To run the caption models in the background |
| `storage`, `unlimitedStorage` | To keep your settings and the models, about 3.7 GB |
| Access to YouTube | To caption its videos before the words are heard |
| Access to other sites | Optional. Asked for when you start captions there, to caption early where possible |

## Limited use

Earsight uses the data described here only to make captions. It is not sold, not shared with anyone and not used for anything else. The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Questions

[Open an issue](https://github.com/wael-mos/earsight/issues) on GitHub. If this page changes, its history is there too.
