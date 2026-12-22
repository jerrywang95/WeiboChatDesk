#!/usr/bin/env bash
# Run with Git Bash from desktop/target/codec. Requires a local MSYS make,
# UCRT64 GCC, NASM, pkgconf, static x264, dav1d, zlib, LAME and mpg123.
set -e
export PATH="$PWD/ucrt64/bin:/usr/bin:/mingw64/bin:$PATH"
export PKG_CONFIG_PATH="$PWD/ucrt64/lib/pkgconfig"
cd ffmpeg-7.1.3
sed 's/lame_set_VBR_quality -lmp3lame /lame_set_VBR_quality -lmp3lame -lmpg123 -lshlwapi /' configure > configure-desk
bash ./configure-desk --target-os=mingw32 --arch=x86_64 --disable-autodetect --enable-static --disable-shared --disable-debug --enable-small --disable-doc --disable-network --disable-ffplay --disable-ffprobe --disable-avdevice --disable-postproc --disable-encoders --disable-muxers --disable-demuxers --disable-filters --enable-gpl --enable-libx264 --enable-libmp3lame --enable-libdav1d --enable-zlib --enable-encoder=libx264,aac,libmp3lame,mjpeg,png --enable-muxer=mp4,mov,mp3,image2,image2pipe,null --enable-demuxer=mov,amr,amrnb,amrwb,mp3,aac,wav,ogg,flac,matroska,mpegts,avi,flv,h264,hevc --enable-filter=aresample,aformat,anull,atrim,trim,null,format,scale,transpose,hflip,vflip,rotate,crop,pad,volume,fps,split,asplit,setpts,asetpts,buffer,buffersink,abuffer,abuffersink --pkg-config=pkgconf --pkg-config-flags=--static --extra-ldflags=-static --extra-libs=-lpthread --extra-cflags=-UX264_API_IMPORTS > ../configure.log 2>&1
make -j8 ffmpeg.exe > ../build.log 2>&1
