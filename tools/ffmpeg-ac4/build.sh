#!/usr/bin/env bash
# Builds ffmpeg-ac4: a small FFmpeg 9.1 that can decode Dolby AC-4, the sound of ATSC 3.0
# (NextGen TV) antenna channels, which regular FFmpeg can't. The engine runs it in front of the
# normal ffmpeg on those channels only, to turn the sound into AC-3 (the picture is copied):
#   ffmpeg-ac4 -i <tuner> -c:v copy -c:a ac3 -f mpegts pipe:1  |  ffmpeg -i pipe:0 ...
# The AC-4 decoder (Paul B Mahol, 2019, LGPL 2.1+) was never merged into FFmpeg; the patch is
# from github.com/funnymanva/ffmpeg-with-ac4 (ported to 9.1). Only LGPL parts, no extra libraries.
#
#   tools/ffmpeg-ac4/build.sh linux   -> build/ffmpeg-ac4/linux/ffmpeg-ac4
#   tools/ffmpeg-ac4/build.sh win     -> build/ffmpeg-ac4/win/ffmpeg-ac4.exe   (needs mingw-w64)
set -euo pipefail
TARGET=${1:-linux}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
WORK=${WORK:-$ROOT/build/ffmpeg-ac4/src}
OUT=$ROOT/build/ffmpeg-ac4/$TARGET
FFMPEG_TAG=n9.1

if [ ! -d "$WORK/.git" ]; then
  rm -rf "$WORK"
  git clone -q --depth 1 -b "$FFMPEG_TAG" https://github.com/FFmpeg/FFmpeg "$WORK"
  (cd "$WORK" && patch -p1 -s < "$HERE/ffmpeg_ac4.patch")
fi
B=$ROOT/build/ffmpeg-ac4/obj-$TARGET
rm -rf "$B" && mkdir -p "$B" "$OUT"
cd "$B"
CROSS=()
if [ "$TARGET" = win ]; then
  CROSS=(--enable-cross-compile --target-os=mingw32 --arch=x86_64 --cross-prefix=x86_64-w64-mingw32- --extra-ldflags=-static)
fi
"$WORK/configure" "${CROSS[@]}" --disable-everything --disable-doc --disable-autodetect \
  --disable-ffplay --disable-ffprobe --disable-debug --enable-small --disable-x86asm \
  --enable-protocol=file,pipe,http,tcp --enable-demuxer=mpegts --enable-muxer=mpegts,null \
  --enable-parser=hevc,h264,mpegvideo,ac3,aac --enable-decoder=ac4 --enable-encoder=ac3 \
  --enable-filter=aresample,aformat,anull --extra-version=garystv-ac4 >configure.log 2>&1 || { tail -30 configure.log ffbuild/config.log; exit 1; }
make -j"$(nproc)" >make.log 2>&1 || { tail -40 make.log; exit 1; }
EXE=ffmpeg; [ "$TARGET" = win ] && EXE=ffmpeg.exe
cp "$EXE" "$OUT/${EXE/ffmpeg/ffmpeg-ac4}"
# The engine opens tuners over HTTP (http://<tuner>:5004/auto/v117.1): make sure that's built in.
grep -qs 'CONFIG_HTTP_PROTOCOL 1' config.h config_components.h || { echo "ffmpeg-ac4 was built without HTTP"; exit 1; }
cp "$HERE/README.md" "$OUT/" 2>/dev/null || true
ls -la "$OUT"
