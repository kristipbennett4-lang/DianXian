#!/bin/sh
set -eu
SOURCE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DESTINATION="$SOURCE/build"
mkdir -p "$DESTINATION"
NAME=${1:-项目与聊天.app}
SITE="$SOURCE/site"
BUNDLE_ID=local.my-ai.project-chat.workspace-main
VERSION=2.13.0
BUNDLE_NAME="项目与聊天"
BUILD_NUMBER=52
case "$NAME" in
  */*|.app) printf '%s\n' '请传入一个应用文件名，不含目录。' >&2; exit 2 ;;
  *.app) ;;
  *) printf '%s\n' '应用文件名须以 .app 结尾。' >&2; exit 2 ;;
esac
TARGET="$DESTINATION/$NAME"
if [ -e "$TARGET" ]; then
  printf '%s\n' "已保留现有应用。请为新版指定新的 .app 文件名。" >&2
  exit 2
fi
STAGING=$(mktemp -d "$DESTINATION/.workspace-client-build.XXXXXX")
BUILD=
cleanup() {
  if [ -n "$BUILD" ]; then rm -rf -- "$BUILD"; fi
  rm -rf -- "$STAGING"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
STAGED="$STAGING/$NAME"
CONTENTS="$STAGED/Contents"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources/Site" "$CONTENTS/Resources/Backend"
BUILD=$(mktemp -d /private/tmp/chat-workspace-build.XXXXXX)
CLANG_MODULE_CACHE_PATH="$BUILD/modules" /usr/bin/swiftc -module-cache-path "$BUILD/swift" \
  -framework AppKit -framework WebKit -framework Quartz "$SOURCE/WorkspaceClient.swift" "$SOURCE/WorkspaceExit.swift" "$SOURCE/WorkspaceStartup.swift" "$SOURCE/WorkspaceDraftBackup.swift" "$SOURCE/WorkspaceMenus.swift" "$SOURCE/WorkspaceInstance.swift" "$SOURCE/WorkspacePreferences.swift" "$SOURCE/WorkspaceFiles.swift" "$SOURCE/WorkspaceExternalFile.swift" -o "$CONTENTS/MacOS/WorkspaceClient"
cp "$SOURCE/ProjectChat.icns" "$CONTENTS/Resources/ProjectChat.icns"
cp "$SITE"/*.js "$SITE"/*.css "$SITE"/index.html "$CONTENTS/Resources/Site/"
cp "$SOURCE/server.py" "$SOURCE/data.py" "$SOURCE/loops.py" "$SOURCE/cloud_import.py" "$SOURCE/artifacts.py" "$SOURCE/attachments.py" "$SOURCE/history_search.py" "$SOURCE/task_routes.py" "$SOURCE/coordinator.py" "$SOURCE/project_book.py" "$SOURCE/point_routing.py" "$SOURCE/parallel_points.py" "$SOURCE/execution_files.py" "$SOURCE/execution_runner.py" "$SOURCE/point_execution.py" "$SOURCE/short_ai.py" "$CONTENTS/Resources/Backend/"
cp "$SOURCE/desktop_catalog.py" "$CONTENTS/Resources/Backend/"
cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>WorkspaceClient</string>
<key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
<key>CFBundleIconFile</key><string>ProjectChat.icns</string>
<key>CFBundleName</key><string>$BUNDLE_NAME</string>
<key>CFBundleDisplayName</key><string>$BUNDLE_NAME</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$BUILD_NUMBER</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSMultipleInstancesProhibited</key><true/>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - "$STAGED"
/usr/bin/codesign --verify --deep --strict "$STAGED"
mv "$STAGED" "$TARGET"
printf '%s\n' "$TARGET"
