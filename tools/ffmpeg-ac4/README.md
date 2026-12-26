# ffmpeg-ac4

A small build of FFmpeg 9.1 (LGPL 2.1 or later) with an AC-4 audio decoder added, so GarysTV can
play the sound of ATSC 3.0 (NextGen TV) antenna channels. GarysTV runs it only on those channels,
in front of the regular ffmpeg, to turn their AC-4 sound into AC-3 (src/core/ac4.js).

Source: FFmpeg tag n9.1 (https://github.com/FFmpeg/FFmpeg/tree/n9.1) plus `ffmpeg_ac4.patch`:
the AC-4 decoder (Paul B Mahol, 2019, extended) from FFmpeg pull request #26821, revision 14
(2026-12-19), as carried on https://github.com/ferrellsl/ffmpeg-ac4/tree/ffmpeg-9.1. The patch is
that branch's libavcodec/{Makefile,allcodecs.c,ac4dec.c,ac4dec_data.h,kbdwin.h} diffed against n9.1.

Until 2026-12-26 the patch came from funnymanva/ffmpeg-with-ac4, an older version that labelled
ATSC 3.0's internal rate (about 46 kHz) as 48 kHz and skipped A-SPX/A-CPL in 5.1, which made
111.1 and 117.1 sound robotic. This version resamples to 48 kHz itself and does 5.1 A-CPL/A-SPX.
It does not do 5.x A-CPL modes 1 and 3 (111.1's 5.1 track): GarysTV then uses the channel's next
sound track (src/core/ac4.js).
Build with `build.sh linux` or `build.sh win` (mingw-w64). No other libraries are included.
The decoder is unofficial and was never merged into FFmpeg.
