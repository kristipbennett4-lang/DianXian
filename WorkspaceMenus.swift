import AppKit

// All workspace commands use the same buttons as a pointer click. Ordinary edit
// actions stay on the responder chain, including fields inside native sheets.
extension WorkspaceClient {
    func installMenus() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = bar.addItem(withTitle: title, action: nil, keyEquivalent: "")
            let child = NSMenu(title: title)
            item.submenu = child
            return child
        }
        func command(_ menu: NSMenu, _ title: String, _ key: String, _ name: String) {
            let item = menu.addItem(withTitle: title, action: #selector(workspaceCommand(_:)), keyEquivalent: key)
            item.target = self
            item.representedObject = name
        }
        let main = menu("项目与聊天")
        main.addItem(withTitle: "关于项目与聊天", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        main.addItem(.separator())
        main.addItem(withTitle: "隐藏项目与聊天", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        main.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h").keyEquivalentModifierMask = [.command, .option]
        main.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        main.addItem(.separator())
        main.addItem(withTitle: "退出项目与聊天", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = menu("文件")
        command(file, "新聊天", "n", "new")
        file.addItem(withTitle: "导入云目录快照…", action: #selector(importCloudCatalog), keyEquivalent: "o").target = self
        file.addItem(.separator())
        file.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        let edit = menu("编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z").keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        for (name, action, key) in [("剪切","cut:","x"),("拷贝","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle: name, action: Selector(action), keyEquivalent: key)
        }
        edit.addItem(.separator())
        edit.addItem(withTitle: "在此聊天中查找…", action: #selector(findInConversation), keyEquivalent: "f").target = self
        command(edit, "搜索项目和聊天…", "k", "search")
        command(edit, "回合导航、收藏与草稿…", "j", "navigate")
        command(edit, "收藏当前回合…", "d", "bookmark")

        let view = menu("显示")
        command(view, "聊天", "1", "chat-mode")
        command(view, "点线", "2", "project-mode")
        command(view, "聊天回合", "3", "map-mode")
        command(view, "切换侧边栏", "\\", "sidebar-toggle")
        view.addItem(.separator())
        command(view, "刷新项目与聊天", "r", "refresh")
        view.addItem(withTitle: "进入全屏幕", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f").keyEquivalentModifierMask = [.control, .command]

        let windows = menu("窗口")
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windows.addItem(.separator())
        NSApp.windowsMenu = windows
        let help = menu("帮助")
        command(help, "快捷键与操作指南", "/", "guide")
        NSApp.helpMenu = help
        NSApp.mainMenu = bar
    }
}
