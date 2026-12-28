# atoll's Cast receiver

The page a Chromecast, a Google TV or a Nest speaker loads when the atoll podcast app casts to it. It's a [Google Cast Web Receiver](https://developers.google.com/cast/docs/web_receiver): Google's receiver framework plays the episode and takes the app's controls, and this page shows the episode's cover art, title and show.

GitHub Pages serves it at <https://johnconrad.github.io/atoll-cast-receiver/>, the address registered for atoll's receiver in the Google Cast developer console. Only this page lives here; the app is elsewhere.

Where it can, the page streams an MP3 in pieces of 256 KB rather than as one long file, because some Nest speakers stop playing plain files after an episode or two (`pieces.js` says how). If the file can't be cut up, or the device won't let the page read it, it plays the plain file. `node --test` runs the tests.
