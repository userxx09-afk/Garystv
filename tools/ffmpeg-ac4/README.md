# ffmpeg-ac4

A small build of FFmpeg 9.1 (LGPL 2.1 or later) with an AC-4 audio decoder added, so GarysTV can
play the sound of ATSC 3.0 (NextGen TV) antenna channels. GarysTV runs it only on those channels,
in front of the regular ffmpeg, to turn their AC-4 sound into AC-3 (src/core/ac4.js).

Source: FFmpeg tag n9.1 (https://github.com/FFmpeg/FFmpeg/tree/n9.1) plus `ffmpeg_ac4.patch`
(the AC-4 decoder by Paul B Mahol, ported to 9.1 at https://github.com/funnymanva/ffmpeg-with-ac4).
Build with `build.sh linux` or `build.sh win` (mingw-w64). No other libraries are included.
The decoder is unofficial and was never merged into FFmpeg.
