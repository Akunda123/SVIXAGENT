/*
    SVDaw 骨架 · 里程碑 1
    ------------------------------------------------------------------
    1) 首次启动：扫描给定目录里的 *.vst3，筛出 Synthesizer V / Instrument X 的插件
       （扫描结果缓存到 exe 同目录 plugin-cache.json，第二次启动秒开）
    2) 进入程序：先让用户选"要载入哪个 SV 版本"
    3) 选中后：创建插件实例 → 打开它自己的编辑器（SV 界面）

    参考：SVMultiCollab/host/Source/Main.cpp 的扫描 + 载入 + 编辑器宿主写法。
*/

#ifdef _WIN32
 #include <windows.h>   // 只为 SetProcessDpiAwarenessContext（在 JUCE 头之前包含）
#endif

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_basics/juce_gui_basics.h>
#include <juce_gui_extra/juce_gui_extra.h>
#include <juce_audio_utils/juce_audio_utils.h>

// 中文界面文本：JUCE 的 String(const char*) 只按 ASCII 解释（>127 会变乱码），
// 中文必须显式走 UTF-8 —— 所以所有中文 UI 字符串都写成 U8(u8"…")。
#ifdef _WIN32
 #include <commctrl.h>
 #pragma comment(lib, "comctl32.lib")
#endif
#define U8(s) juce::String::fromUTF8(s)

// [2026-12-27] 独立 audio-mode 副本：automix 数据目录由 Electron 启动时用环境变量给（AKDAGENT_AUTOMIX_DIR）；
//   没给就从 exe 往上找 tools/automix（开发态）或 knowledge/tools/automix（打包态）。
static juce::File akdAutomixDir()
{
    const auto env = juce::SystemStats::getEnvironmentVariable ("AKDAGENT_AUTOMIX_DIR", {});
    if (env.isNotEmpty()) { juce::File f (env); if (f.isDirectory()) return f; }
    auto d = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
    for (int i = 0; i < 12 && d.getFullPathName().isNotEmpty(); ++i)
    {
        auto f = d.getChildFile ("tools").getChildFile ("automix");
        if (f.isDirectory()) return f;
        auto g = d.getChildFile ("knowledge").getChildFile ("tools").getChildFile ("automix");
        if (g.isDirectory()) return g;
        d = d.getParentDirectory();
    }
    return juce::File();
}

// [2026-12-22] VST3 编辑器是原生子窗口 → 在 HWND 层截右键（JUCE 的 mouseListener 收不到）
namespace {
    static std::map<HWND, std::function<void()>> g_pluginRc;
    static LRESULT CALLBACK svdawPluginSubProc (HWND h, UINT msg, WPARAM w, LPARAM l, UINT_PTR, DWORD_PTR)
    {
        if (msg == WM_RBUTTONDOWN)
        {
            auto it = g_pluginRc.find (h);
            if (it != g_pluginRc.end() && it->second) { it->second(); return 1; }
        }
        if (msg == WM_RBUTTONUP || msg == WM_CONTEXTMENU) return 1;   // 吞掉，别让插件自己弹
        return DefSubclassProc (h, msg, w, l);
    }
}

//==============================================================================
// DPI 感知：必须在**任何窗口创建之前**设，否则 WebView2（SV 的设置/欢迎页）白屏、
// JUCE 自己的坐标也会被系统虚拟化。用静态初始化抢在 juce::initialiseJuce_GUI 前面。
//   ⚠️ 不要改回 /MANIFESTINPUT 自定义 manifest —— 那条路会报"并行配置不正确"(SxS)。
namespace
{
    static int (*g_forceUnhide)() = nullptr;   // svhook.dll!svdaw_unhide_webviews
    struct ProcessDpiAwarenessInit
    {
        ProcessDpiAwarenessInit()
        {
           #ifdef _WIN32
            using Fn = BOOL (WINAPI*) (DPI_AWARENESS_CONTEXT);
            if (auto user32 = ::GetModuleHandleA ("User32.dll"))
                if (auto setCtx = (Fn) ::GetProcAddress (user32, "SetProcessDpiAwarenessContext"))
                    setCtx (DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            // 尽早把主线程设成 STA：WebView2（SV2 的设置/面板）要求 STA，
            // 而我们的日志显示套间是 "other/qual=0"，说明从没人在这个线程上初始化过 COM。
            // 必须在任何窗口/插件创建之前做，所以放在静态初始化里。
            ::CoInitializeEx (nullptr, COINIT_APARTMENTTHREADED);
           #endif
        }
    };

    static ProcessDpiAwarenessInit processDpiAwarenessInit;

    // WebView2 要求创建它的线程是 **STA**。VST3 扫描/实例化有可能把消息线程改成 MTA，
    // 那样 SV 内嵌的 WebView2 创建会失败 —— 表现就是设置页/欢迎页白屏。
    juce::String describeComApartment()
    {
       #ifdef _WIN32
        APTTYPE type {};
        APTTYPEQUALIFIER qual {};
        const HRESULT hr = ::CoGetApartmentType (&type, &qual);
        if (FAILED (hr)) return "unknown(hr=" + juce::String ((int) hr) + ")";
        const char* name = (type == APTTYPE_MTA) ? "MTA"
                         : (type == APTTYPE_STA) ? "STA" : "other";
        return juce::String (name) + "/qual=" + juce::String ((int) qual);
       #else
        return "n/a";
       #endif
    }

    // WebView2 的 user data folder 默认是 %APPDATA%\Dreamtonics\...\webview2（或 SV 自己算的
    // %TEMP%\webview2_temp_<宿主标签>\EBWebView）。
    // ⚠️ 2026-11-15 实测：我们这种"未识别宿主"拿到 `webview2_temp_Unknown`，那个 profile
    //    **永远建不出来** ⇒ SV 的 webview 一直是 0×0、设置页只剩白底。
    // 给我们的进程单独指一个目录（放在 exe 旁边，父目录必然存在），profile 就能正常生成。
    void usePrivateWebViewDataFolder()
    {
       #ifdef _WIN32
        auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                          .getParentDirectory();
        const juce::String dir = exeDir.getChildFile ("webview-profile").getFullPathName();
        ::CreateDirectoryW (dir.toWideCharPointer(), nullptr);
        ::SetEnvironmentVariableA ("WEBVIEW2_USER_DATA_FOLDER", dir.toRawUTF8());
       #endif
    }

   #ifdef _WIN32
    // 找 WebView2 runtime 里的 msedgewebview2.exe（预热用）
    juce::File findWebView2BrowserExe()
    {
        char buf[MAX_PATH] {};
        if (::GetEnvironmentVariableA ("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", buf, MAX_PATH) > 0)
        {
            juce::File f (juce::String (buf) + "\\msedgewebview2.exe");
            if (f.existsAsFile()) return f;
        }

        juce::File best;
        juce::String bestVer;
        for (auto rootPath : { juce::String ("C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application"),
                               juce::String ("C:\\Program Files\\Microsoft\\EdgeWebView\\Application") })
        {
            juce::File root (rootPath);
            if (! root.isDirectory()) continue;
            for (const auto& sub : juce::RangedDirectoryIterator (root, false, "*", juce::File::findDirectories))
            {
                auto cand = sub.getFile().getChildFile ("msedgewebview2.exe");
                if (! cand.existsAsFile()) continue;
                auto ver = sub.getFile().getFileName();
                if (ver.compareNatural (bestVer) > 0) { bestVer = ver; best = cand; }
            }
        }
        return best;
    }

    // 这个 profile 还没有 "Local State" ⇒ 说明 WebView2 从没在里面初始化过。
    // 第一趟 SV 的 webview 会因此起不来（设置页白屏、第二次才好）。
    // 预热：直接让 msedgewebview2.exe 在这个 profile 上跑几秒，把目录结构建出来再杀掉。
    juce::String warmUpWebViewProfile (const juce::File& profileDir)
    {
        auto localState = profileDir.getChildFile ("EBWebView").getChildFile ("Local State");
        if (localState.existsAsFile()) return "skip:already-warm";

        auto exe = findWebView2BrowserExe();
        if (! exe.existsAsFile()) return "skip:no-msedgewebview2";

        juce::StringArray cmd;
        cmd.add (exe.getFullPathName());
        cmd.add ("--embedded-browser-webview=1");
        cmd.add ("--user-data-dir=" + profileDir.getChildFile ("EBWebView").getFullPathName().quoted());
        cmd.add ("--headless");
        cmd.add ("--noerrdialogs");
        cmd.add ("--disable-gpu");

        juce::ChildProcess proc;
        if (! proc.start (cmd))
            return "fail:start (" + exe.getFullPathName() + ")";

        // 成功判据：EBWebView 目录里出现结构（Local State / Default 之类），
        // 不要求必须是某个具体文件 —— 实测 headless 预热时 Local State 可能稍后才落盘。
        auto populated = [&profileDir]
        {
            return profileDir.getChildFile ("EBWebView").getNumberOfChildFiles (juce::File::findFilesAndDirectories) > 8
                || profileDir.getChildFile ("EBWebView").getChildFile ("Local State").existsAsFile();
        };

        const auto t0 = juce::Time::getMillisecondCounterHiRes();
        for (int i = 0; i < 90 && ! populated(); ++i)
            juce::Thread::sleep (100);

        const bool ok = populated();
        proc.kill();
        return (ok ? "ok:" : "fail:timeout:") + juce::String ((int) (juce::Time::getMillisecondCounterHiRes() - t0)) + "ms";
    }
   #endif
    void ensureStaOnThisThread()
    {
       #ifdef _WIN32
        ::CoInitializeEx (nullptr, COINIT_APARTMENTTHREADED);   // 已是 STA 时返回 S_FALSE，无害
       #endif
    }
}


//==============================================================================
namespace
{
    //==========================================================================
    // 配色：从 SV2 自己的界面采样（截图直方图 + 取色）得来，别再自创
    //   #181818 窗口/顶栏最暗 · #202020 略高一档 · #282828 面板（出现最多）
    //   #383838 选中/悬停 · #505058 边框 · 文字 #E4E4E6 · 次要文字 #9A9AA2
    //   强调色 #79D825（SV 的绿：播放键/主按钮/参数线）
    namespace SvColours
    {
        const juce::Colour bg0    { 0xff181818 };   // 窗口底 / 顶栏
        const juce::Colour bg1    { 0xff202020 };   // 列表底 / 输入框
        const juce::Colour bg2    { 0xff282828 };   // 面板
        const juce::Colour bg3    { 0xff383838 };   // 选中 / 悬停
        const juce::Colour border { 0xff45454a };   // 分隔线
        const juce::Colour text   { 0xffe4e4e6 };   // 正文
        const juce::Colour dim    { 0xff9a9aa2 };   // 次要文字
        const juce::Colour accent { 0xff79d825 };   // SV 绿
        const juce::Colour accentDark { 0xff5aa818 };
    }

    //==========================================================================
    // 极简 LookAndFeel：只把颜色/圆角改成 SV 的观感
    class SvLookAndFeel final : public juce::LookAndFeel_V4
    {
    public:
        SvLookAndFeel()
        {
            setColour (juce::ResizableWindow::backgroundColourId, SvColours::bg0);

            setColour (juce::TextButton::buttonColourId,    SvColours::bg3);
            setColour (juce::TextButton::buttonOnColourId,  SvColours::accent);
            setColour (juce::TextButton::textColourOffId,   SvColours::text);
            setColour (juce::TextButton::textColourOnId,    SvColours::bg0);

            setColour (juce::Label::textColourId,           SvColours::text);

            setColour (juce::ListBox::backgroundColourId,   SvColours::bg1);
            setColour (juce::ListBox::outlineColourId,      SvColours::border);

            setColour (juce::TextEditor::backgroundColourId, SvColours::bg1);
            setColour (juce::TextEditor::textColourId,       SvColours::dim);
            setColour (juce::TextEditor::outlineColourId,    SvColours::border);
            setColour (juce::TextEditor::focusedOutlineColourId, SvColours::accent);

            setColour (juce::ScrollBar::thumbColourId,       SvColours::bg3);
            setColour (juce::ScrollBar::trackColourId,       SvColours::bg1);

            setColour (juce::ComboBox::backgroundColourId,   SvColours::bg1);
            setColour (juce::ComboBox::outlineColourId,      SvColours::border);
            setColour (juce::ComboBox::textColourId,         SvColours::text);

            setColour (juce::PopupMenu::backgroundColourId,  SvColours::bg1);
            setColour (juce::PopupMenu::textColourId,        SvColours::text);
            setColour (juce::PopupMenu::highlightedBackgroundColourId, SvColours::accent);
            setColour (juce::PopupMenu::highlightedTextColourId,       SvColours::bg0);
        }

        // 按钮：SV 那种扁平小圆角
        void drawButtonBackground (juce::Graphics& g, juce::Button& b,
                                   const juce::Colour& backgroundColour,
                                   bool isMouseOver, bool isButtonDown) override
        {
            auto r = b.getLocalBounds().toFloat().reduced (0.5f);
            auto base = backgroundColour;

            if (b.getToggleState())
                base = b.findColour (juce::TextButton::buttonOnColourId);

            if (isButtonDown)      base = base.brighter (0.10f);
            else if (isMouseOver)  base = base.brighter (0.06f);

            g.setColour (base);
            g.fillRoundedRectangle (r, 3.0f);

            g.setColour (SvColours::border.withAlpha (0.6f));
            g.drawRoundedRectangle (r, 3.0f, 1.0f);
        }

        juce::Font getTextButtonFont (juce::TextButton&, int buttonHeight) override
        {
            return juce::Font (juce::FontOptions (juce::jmin (14.0f, (float) buttonHeight * 0.55f)));
        }
    };

    //==========================================================================
    constexpr const char* kCacheFileName = "plugin-cache.json";
    constexpr const char* kDefaultScanDir = "C:\\Program Files\\Common Files\\VST3";

    // 文件名里出现这些词的才算候选（真正的类型名在载入时再确认）
    // 默认隐藏 ARA 变体：我们不实现 ARA 宿主，列出来只会误导（--show-ara 可打开）
    bool gShowAra = false;
    bool gShowSv2 = false;   // 默认停用 SV2（设置/WebView 有问题，先用 SV1）

    const juce::StringArray kNameHints { "synthesizer", "synthv", "svflat", "instrument x", "instrumentx" };

    struct PluginEntry
    {
        juce::File   file;
        juce::String label;      // 显示名（友好名，不是文件名）
        juce::String version;    // 文件版本（可能为空）
        bool         isAra = false;

        juce::String rowText() const
        {
            auto s = label;
            if (version.isNotEmpty()) s << "   v" << version;
            return s;
        }
    };

    // 文件名 → 友好名（用户要一眼看清是哪个 SV 版本）
    juce::String friendlyLabel (const juce::String& fileNameNoExt, bool isAra)
    {
        auto n = fileNameNoExt.toLowerCase();
        juce::String base;

        if (n.contains ("instrument x") || n.contains ("instrumentx"))
            base = "Instrument X";
        else if (n.contains ("studio 2") || n.contains ("studio2"))
            base = "Synthesizer V Studio 2";
        else if (n.contains ("svflat") || n.contains ("synthv-flat") || n.contains ("flat"))
            base = "Synthesizer V Flat";
        else if (n.contains ("synthv-studio-plugin"))
            base = "Synthesizer V Studio (SV1)";
        else if (n.contains ("synthv"))
            base = "Synthesizer V Studio";
        else
            base = fileNameNoExt;

        if (isAra) base << " (ARA)";
        return base;
    }

    // 排序：SV Studio 2 → SV Studio(SV1) → SV Flat → Instrument X；同族内普通版在 ARA 前
    int familyRank (const PluginEntry& e)
    {
        auto n = e.label.toLowerCase();
        int base = 50;

        if (n.startsWith ("synthesizer v studio 2"))   base = 0;
        else if (n.startsWith ("synthesizer v studio")) base = 2;
        else if (n.startsWith ("synthesizer v flat") || n.startsWith ("svflat")) base = 4;
        else if (n.startsWith ("instrument x"))         base = 20;

        return base + (e.isAra ? 1 : 0);
    }

    juce::File appDir()
    {
        return juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
    }


    void dbg (const juce::String& s)
    {
        static const auto f = appDir().getChildFile ("svdaw-log.txt");
        f.appendText (juce::Time::getCurrentTime().toString (false, true, true, true) + "  " + s + "\n", false, false, "\r\n");
    }

    juce::StringArray defaultDirs()
    {
        juce::StringArray d { kDefaultScanDir };
        return d;
    }

    //----------------------------------------------------------------------
    juce::StringArray scanDirsFromCommandLine (const juce::StringArray& args)
    {
        juce::StringArray dirs;
        for (int i = 0; i < args.size(); ++i)
            if (args[i] == "--dir" && i + 1 < args.size())
                dirs.add (juce::File (args[i + 1]).getFullPathName());
        return dirs;
    }

    juce::StringArray scanDirsFromConfig()
    {
        juce::StringArray dirs;
        auto f = appDir().getChildFile ("scan-dirs.json");
        if (! f.existsAsFile()) return dirs;

        auto parsed = juce::JSON::parse (f.loadFileAsString());
        auto* obj = parsed.getDynamicObject();
        if (obj == nullptr) return dirs;

        if (auto* arr = obj->getProperty ("dirs").getArray())
            for (auto& v : *arr)
                dirs.add (juce::File (v.toString()).getFullPathName());
        return dirs;
    }

    //----------------------------------------------------------------------
    std::vector<PluginEntry> scanDirs (const juce::StringArray& dirs, juce::String& report)
    {
        std::vector<PluginEntry> out;
        juce::StringArray seen;

        for (auto& d : dirs)
        {
            const juce::File root (d);
            if (! root.isDirectory())
            {
                report << U8(u8"跳过（不存在）：") << d << "\n";
                continue;
            }

            int hits = 0;
            for (const auto& e : juce::RangedDirectoryIterator (root, true, "*.vst3", juce::File::findFiles))
            {
                const auto file = e.getFile();
                const auto name = file.getFileNameWithoutExtension();

                bool wanted = false;
                for (auto& w : kNameHints)
                    if (name.containsIgnoreCase (w)) { wanted = true; break; }

                if (! wanted) continue;
                if (seen.contains (file.getFullPathName())) continue;
                seen.add (file.getFullPathName());

                PluginEntry pe;
                pe.file    = file;
                pe.version = file.getVersion();
                pe.isAra   = name.containsIgnoreCase ("ara");
                if (pe.isAra && ! gShowAra) continue;   // 默认不列 ARA 变体
                if (! gShowSv2 && pe.label.startsWithIgnoreCase ("Synthesizer V Studio 2"))
                    continue;                          // 默认停用 SV2（--show-sv2 可打开）
                pe.label   = friendlyLabel (name, pe.isAra);
                out.push_back (pe);
                ++hits;
            }
            report << U8(u8"扫描 ") << d << U8(u8" ⇒ 命中 ") << hits << U8(u8" 个候选\n");
        }

        // SV 家族在前、普通版在 ARA 前、同族按名字
        std::stable_sort (out.begin(), out.end(), [] (const PluginEntry& a, const PluginEntry& b)
        {
            const int ra = familyRank (a), rb = familyRank (b);
            if (ra != rb) return ra < rb;
            return a.label.compareIgnoreCase (b.label) < 0;
        });

        // 同名条目（例如 SVflat.vst3 与 synthv-flat.vst3）用文件名后缀区分，避免列表里两行一模一样
        for (size_t i = 0; i < out.size(); ++i)
            for (size_t j = i + 1; j < out.size(); ++j)
                if (out[i].label == out[j].label)
                {
                    if (! out[i].label.containsChar ('|'))
                        out[i].label << "  |  " << out[i].file.getFileNameWithoutExtension();
                    out[j].label << "  |  " << out[j].file.getFileNameWithoutExtension();
                }

        return out;
    }

    //----------------------------------------------------------------------
    // 缓存（第 2 次启动秒开）
    juce::var entriesToVar (const std::vector<PluginEntry>& es)
    {
        juce::Array<juce::var> arr;
        for (auto& e : es)
        {
            auto* o = new juce::DynamicObject();
            o->setProperty ("path",    e.file.getFullPathName());
            o->setProperty ("label",   e.label);
            o->setProperty ("version", e.version);
            o->setProperty ("ara",     e.isAra);
            arr.add (juce::var (o));
        }
        return juce::var (arr);
    }

    std::vector<PluginEntry> entriesFromVar (const juce::var& v)
    {
        std::vector<PluginEntry> out;
        if (auto* arr = v.getArray())
        {
            for (auto& item : *arr)
            {
                auto* o = item.getDynamicObject();
                if (o == nullptr) continue;

                PluginEntry e;
                e.file    = juce::File (o->getProperty ("path").toString());
                if (! e.file.exists()) continue;
                e.label   = o->getProperty ("label").toString();
                e.version = o->getProperty ("version").toString();
                e.isAra   = (bool) o->getProperty ("ara");
                out.push_back (e);
            }
        }
        return out;
    }

    void saveCache (const juce::StringArray& dirs, const std::vector<PluginEntry>& es)
    {
        auto* o = new juce::DynamicObject();
        juce::Array<juce::var> d;
        for (auto& x : dirs) d.add (x);
        o->setProperty ("dirs",    juce::var (d));
        o->setProperty ("plugins", entriesToVar (es));
        o->setProperty ("scannedAt", juce::Time::getCurrentTime().toISO8601 (true));

        appDir().getChildFile (kCacheFileName)
                .replaceWithText (juce::JSON::toString (juce::var (o), true));
    }

    bool loadCache (juce::StringArray& dirsOut, std::vector<PluginEntry>& entriesOut)
    {
        auto f = appDir().getChildFile (kCacheFileName);
        if (! f.existsAsFile()) return false;

        auto parsed = juce::JSON::parse (f.loadFileAsString());
        auto* o = parsed.getDynamicObject();
        if (o == nullptr) return false;

        if (auto* arr = o->getProperty ("dirs").getArray())
            for (auto& v : *arr) dirsOut.add (v.toString());

        entriesOut = entriesFromVar (o->getProperty ("plugins"));
        return ! entriesOut.empty();
    }

    //----------------------------------------------------------------------
    // 上次选过的插件（下次启动默认选中它）
    juce::File settingsFile() { return appDir().getChildFile ("settings.json"); }

    juce::String loadLastPluginPath()
    {
        auto f = settingsFile();
        if (! f.existsAsFile()) return {};
        auto parsed = juce::JSON::parse (f.loadFileAsString());
        if (auto* o = parsed.getDynamicObject())
            return o->getProperty ("lastPlugin").toString();
        return {};
    }

    void saveLastPluginPath (const juce::String& path)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("lastPlugin", path);
        o->setProperty ("updatedAt", juce::Time::getCurrentTime().toISO8601 (true));
        settingsFile().replaceWithText (juce::JSON::toString (juce::var (o), true));
    }

    //==========================================================================
    // .svp 读取（里程碑 3 的免桥路线）
    //
    // 结构（SV2 2.3.0，实测于用户工程 车窗3-SV2.svp）：
    //   time.tempo[]  = { position, bpm }
    //   time.meter[]  = { index, numerator, denominator }
    //   library[]     = 音符组定义 { uuid, name, notes[] }   ← 音符数据都在这
    //   tracks[]      = { name, mainRef{...}, mainGroup, groups[] }
    //   track 上的实例（mainRef / groups[]）用 **groupID** 指向 library[].uuid
    //   ⇒ 轨的音符 = 各实例 groupID 对应的 library 组的 notes
    //   时间单位 blick：1 四分音符 = 705600000
    //==========================================================================
    namespace svp
    {
        constexpr double kQuarterBlick = 705600000.0;

        struct Note
        {
            double onsetQ = 0.0;     // 起点（四分音符数）
            double durQ   = 0.0;     // 时长（四分音符数）
            int    pitch  = 60;
            juce::String lyric;
        };

        struct Track
        {
            juce::String name;
            std::vector<Note> notes;
            juce::String source;     // 来自哪个音符组（调试用）
        };

        struct Project
        {
            juce::File file;
            double bpm = 120.0;
            int    timesigNum = 4, timesigDen = 4;
            std::vector<Track> tracks;
            juce::String error;

            int totalNotes() const
            {
                int n = 0;
                for (auto& t : tracks) n += (int) t.notes.size();
                return n;
            }
        };

        inline double blickToQuarter (juce::var v)
        {
            return (double) v / kQuarterBlick;
        }

        inline std::vector<Note> parseNotes (const juce::var& notesVar)
        {
            std::vector<Note> out;
            if (auto* arr = notesVar.getArray())
            {
                out.reserve ((size_t) arr->size());
                for (auto& nv : *arr)
                {
                    auto* o = nv.getDynamicObject();
                    if (o == nullptr) continue;

                    Note n;
                    n.onsetQ = blickToQuarter (o->getProperty ("onset"));
                    n.durQ   = blickToQuarter (o->getProperty ("duration"));
                    n.pitch  = (int) o->getProperty ("pitch");
                    n.lyric  = o->getProperty ("lyrics").toString();
                    out.push_back (n);
                }
            }
            return out;
        }

        inline bool load (const juce::File& file, Project& p)
        {
            p = Project{};
            p.file = file;

            if (! file.existsAsFile())
            {
                p.error = U8(u8"文件不存在");
                return false;
            }

            auto text = file.loadFileAsString();
            auto parsed = juce::JSON::parse (text);
            auto* root = parsed.getDynamicObject();

            if (root == nullptr)
            {
                p.error = U8(u8"不是合法 JSON（.svp 应为明文 JSON）");
                return false;
            }

            // 速度 / 拍号
            if (auto* timeObj = root->getProperty ("time").getDynamicObject())
            {
                if (auto* tempos = timeObj->getProperty ("tempo").getArray())
                    for (auto& tv : *tempos)
                        if (auto* t = tv.getDynamicObject())
                        {
                            p.bpm = (double) t->getProperty ("bpm");
                            break;
                        }

                if (auto* meters = timeObj->getProperty ("meter").getArray())
                    for (auto& mv : *meters)
                        if (auto* m = mv.getDynamicObject())
                        {
                            p.timesigNum = (int) m->getProperty ("numerator");
                            p.timesigDen = (int) m->getProperty ("denominator");
                            break;
                        }
            }

            // library：uuid → 音符
            std::map<juce::String, std::vector<Note>> lib;
            std::map<juce::String, juce::String> libName;

            if (auto* library = root->getProperty ("library").getArray())
                for (auto& gv : *library)
                    if (auto* g = gv.getDynamicObject())
                    {
                        const auto uuid = g->getProperty ("uuid").toString();
                        lib[uuid] = parseNotes (g->getProperty ("notes"));
                        libName[uuid] = g->getProperty ("name").toString();
                    }

            // tracks
            if (auto* tracks = root->getProperty ("tracks").getArray())
            {
                for (auto& tv : *tracks)
                {
                    auto* t = tv.getDynamicObject();
                    if (t == nullptr) continue;

                    Track tr;
                    tr.name = t->getProperty ("name").toString();

                    // 实例列表：mainRef + groups[]
                    auto addInstance = [&] (const juce::var& instVar)
                    {
                        auto* inst = instVar.getDynamicObject();
                        if (inst == nullptr) return;

                        const auto groupID = inst->getProperty ("groupID").toString();
                        const auto id = inst->getProperty ("uuid").toString();

                        // ① 实例自带 notes（旧格式）
                        auto own = parseNotes (inst->getProperty ("notes"));
                        if (! own.empty())
                        {
                            tr.notes.insert (tr.notes.end(), own.begin(), own.end());
                            if (tr.source.isEmpty()) tr.source = U8(u8"实例内嵌");
                            return;
                        }

                        // ② 走 library
                        if (auto it = lib.find (groupID); it != lib.end() && ! it->second.empty())
                        {
                            tr.notes.insert (tr.notes.end(), it->second.begin(), it->second.end());
                            tr.source = libName[groupID];
                        }
                        juce::ignoreUnused (id);
                    };

                    addInstance (t->getProperty ("mainRef"));

                    if (auto* groups = t->getProperty ("groups").getArray())
                        for (auto& gv : *groups)
                            addInstance (gv);

                    p.tracks.push_back (std::move (tr));
                }
            }

            std::sort (p.tracks.begin(), p.tracks.end(), [] (const Track& a, const Track& b)
            {
                return a.notes.size() > b.notes.size();
            });

            if (p.tracks.empty())
            {
                p.error = U8(u8"没读到任何轨道");
                return false;
            }
            return true;
        }

        //------------------------------------------------------------------
        // 宿主数据（DAW 映射 / 轨道设置）—— 存在 .svp 的 scriptData.svdaw
        //   SV1 自己保存时会把 scriptData 丢弃（实测），所以由宿主负责：
        //     宿主写 = 带数据；SV 保存后 → 宿主把数据合并回去（文件层，不经 SV）
        //------------------------------------------------------------------
        inline juce::String trimToJsonObject (const juce::String& text)
        {
            // SV 保存的文件尾部常带填充，按最后一个 '}' 截断
            const int end = text.lastIndexOfChar ('}');
            return end >= 0 ? text.substring (0, end + 1) : text;
        }

        inline juce::var readHostData (const juce::File& f)
        {
            if (! f.existsAsFile()) return {};
            auto root = juce::JSON::parse (trimToJsonObject (f.loadFileAsString()));
            auto sd = root.getProperty ("scriptData", {});
            if (! sd.isObject()) return {};
            return sd.getProperty ("svdaw", {});
        }

        inline bool writeHostData (const juce::File& f, const juce::var& hostData)
        {
            if (! f.existsAsFile()) return false;

            auto root = juce::JSON::parse (trimToJsonObject (f.loadFileAsString()));
            if (! root.isObject() || root.getDynamicObject() == nullptr) return false;

            juce::var sd = root.getProperty ("scriptData", {});
            if (sd.getDynamicObject() == nullptr)
            {
                sd = juce::var (new juce::DynamicObject());
                root.getDynamicObject()->setProperty ("scriptData", sd);
            }

            sd.getDynamicObject()->setProperty ("svdaw", hostData);

            juce::TemporaryFile temp (f);
            {
                auto os = temp.getFile().createOutputStream();
                if (os == nullptr) return false;
                os->writeText (juce::JSON::toString (root, false), false, false, "\n");
                os->flush();
            }
            return temp.overwriteTargetFileWithTemporary();
        }
    }
}

//==============================================================================
// 选插件（第一次进入程序看到的就是这个）
class PluginChooser final : public juce::Component,
                            private juce::ListBoxModel
{
public:
    PluginChooser()
    {
        addAndMakeVisible (title);
        title.setText (U8(u8"选择要载入的 SV / Instrument X 插件"), juce::dontSendNotification);
        title.setFont (juce::Font (18.0f, juce::Font::bold));
        title.setColour (juce::Label::textColourId, SvColours::text);

        addAndMakeVisible (list);
        list.setModel (this);
        list.setRowHeight (24);
        list.setColour (juce::ListBox::backgroundColourId, SvColours::bg2);
        list.setColour (juce::ListBox::outlineColourId, SvColours::border);
        list.setOutlineThickness (1);

        addAndMakeVisible (detail);
        detail.setFont (juce::Font (12.0f));
        detail.setColour (juce::Label::textColourId, SvColours::dim);

        addAndMakeVisible (rescanBtn);
        rescanBtn.onClick = [this] { if (onRescan) onRescan(); };

        loadBtn.setColour (juce::TextButton::buttonColourId, SvColours::accent);
        loadBtn.setColour (juce::TextButton::textColourOffId,  SvColours::bg0);
        addAndMakeVisible (loadBtn);
        loadBtn.onClick = [this] { loadSelected(); };

        addAndMakeVisible (status);
        status.setFont (juce::Font (12.0f));
        status.setColour (juce::Label::textColourId, SvColours::accent);
        status.setJustificationType (juce::Justification::topLeft);

        addAndMakeVisible (logBox);
        logBox.setMultiLine (true);
        logBox.setReadOnly (true);
        logBox.setFont (juce::Font (11.0f));
        logBox.setColour (juce::TextEditor::backgroundColourId, SvColours::bg0);
        logBox.setColour (juce::TextEditor::textColourId, SvColours::dim);
    }

    std::function<void()> onRescan;
    std::function<void (const PluginEntry&)> onLoad;

    void setEntries (std::vector<PluginEntry> es)
    {
        entries = std::move (es);
        list.updateContent();
        list.repaint();

        if (! entries.empty())
        {
            int pre = 0;
            if (preferredPath.isNotEmpty())
                for (int i = 0; i < (int) entries.size(); ++i)
                    if (entries[(size_t) i].file.getFullPathName() == preferredPath) { pre = i; break; }

            list.selectRow (pre);
        }
        else
        {
            detail.setText (U8(u8"没找到候选。检查扫描目录，或点「重新扫描」。"), juce::dontSendNotification);
            loadBtn.setEnabled (false);
        }
        resized();
    }

    const std::vector<PluginEntry>& getEntries() const { return entries; }

    void setPreferred (const juce::String& path) { preferredPath = path; }
    void setStatus (const juce::String& s) { status.setText (s, juce::dontSendNotification); }
    void setLog (const juce::String& s) { logBox.setText (s); logBox.moveCaretToEnd(); }
    void setBusy (bool busy)
    {
        busyState = busy;
        loadBtn.setEnabled (! busy && list.getSelectedRow() >= 0);
        rescanBtn.setEnabled (! busy);
        list.setEnabled (! busy);
    }

    void paint (juce::Graphics& g) override { g.fillAll (SvColours::bg0); }

    void resized() override
    {
        auto r = getLocalBounds().reduced (12);
        title.setBounds (r.removeFromTop (26));
        r.removeFromTop (6);

        auto bottom = r.removeFromBottom (150);
        auto row = r.removeFromTop (26);
        loadBtn.setBounds (row.removeFromRight (110));
        row.removeFromRight (6);
        rescanBtn.setBounds (row.removeFromRight (110));

        detail.setBounds (r.removeFromBottom (22));
        list.setBounds (r.withTrimmedTop (6));

        status.setBounds (bottom.removeFromTop (20));
        logBox.setBounds (bottom.reduced (0, 4));
    }

private:
    int getNumRows() override { return (int) entries.size(); }

    void paintListBoxItem (int row, juce::Graphics& g, int w, int h, bool selected) override
    {
        if (row < 0 || row >= (int) entries.size()) return;
        if (selected)
        {
            g.setColour (SvColours::bg3);
            g.fillRect (0, 0, w, h);
        }
        g.setColour (SvColours::text);
        g.setFont (juce::Font (13.0f));
        g.drawText (entries[(size_t) row].rowText(), 8, 0, w - 16, h, juce::Justification::centredLeft);
    }

    void selectedRowsChanged (int row) override
    {
        loadBtn.setEnabled (row >= 0 && ! busyState);
        if (row >= 0 && row < (int) entries.size())
        {
            auto& e = entries[(size_t) row];
            auto kb = (double) e.file.getSize() / 1024.0;
            detail.setText (e.file.getFullPathName() + U8(u8"   ·   ") + juce::String (kb, 1) + " KB",
                            juce::dontSendNotification);
        }
    }

    void listBoxItemDoubleClicked (int row, const juce::MouseEvent&) override
    {
        if (row >= 0 && ! busyState) loadSelected();
    }

    void loadSelected()
    {
        auto row = list.getSelectedRow();
        if (row < 0 || row >= (int) entries.size()) return;
        if (onLoad) onLoad (entries[(size_t) row]);
    }

    std::vector<PluginEntry> entries;
    juce::String preferredPath;

    juce::Label     title, detail, status;
    juce::ListBox   list;
    juce::TextButton rescanBtn { U8(u8"重新扫描") }, loadBtn { U8(u8"载入") };
    juce::TextEditor logBox;
    bool busyState = false;
};

//==============================================================================
// 里程碑 2：把插件的**全部输出总线**打开，逐路测电平 + 自建 transport
//   关键坑（01 §5.3）：AudioProcessorPlayer 会协商成 2 路，所以这里自己实现回调。
class SvAudioEngine final : public juce::AudioIODeviceCallback,
                            public juce::AudioPlayHead
{
public:
    static constexpr int kMaxBuses = 16;

    void attach (juce::AudioPluginInstance* p)  { plugin = p; }
    void detach()                               { plugin = nullptr; }

    //------------------------------------------------------------------
    // 按指定通道类型打开全部输出总线（stereo / mono）
    //   ⚠️ SV2 的"插件通道布局"不在它自己的状态里（两份 FLP 字节全同），
    //      它按宿主给的总线配置在运行时决定 ⇒ 试 mono 看看（--mono-buses）
    static bool applyBusLayout (juce::AudioPluginInstance& p, bool mono)
    {
        juce::AudioProcessor::BusesLayout layout;
        const int n = juce::jmax (1, p.getBusCount (false));

        for (int i = 0; i < n; ++i)
            layout.outputBuses.add (mono ? juce::AudioChannelSet::mono()
                                         : juce::AudioChannelSet::stereo());

        return p.setBusesLayout (layout);
    }

    static bool forceAllStereo (juce::AudioPluginInstance& p) { return applyBusLayout (p, false); }

    bool monoBuses = false;                       // --mono-buses：16 条总线全用 mono（模仿 FL）
    void setMonoBuses (bool b) { monoBuses = b; }

    // --silent-capture：录制期间把送声卡的信号清成 0（录音内容不变）
    void setMuteOutputWhileCapturing (bool b) { muteOutputWhileCapturing.store (b); }

    //------------------------------------------------------------------
    void setPlaying (bool p)
    {
        if (! p) { samplePos.store (0); ppq.store (0.0); }

        // 录制：开始播放时布防，停止时自动把已录内容写成 WAV
        if (p && ! playing.load())
            // SV 加载工程后要离线渲染约 40 秒，这段输出是静音；
            // 30 秒窗口几乎全落在渲染期 ⇒ 默认改 120 秒（可用 --capture-secs 调）
            armCapture (captureSecs > 0 ? captureSecs : 120);
        if (! p && captureArmed.load())
        {
            disarmCapture();
            if (getCaptureFrames() > 0)
            {
                const bool ok = writeCaptureToFile();
                juce::Logger::writeToLog ("capture write: " + juce::String (ok ? "ok" : "fail")
                                           + " frames=" + juce::String (getCaptureFrames())
                                           + " -> " + getCaptureFile().getFullPathName());
            }
                  if (busCaptureFrames.load() > 0)
                  {
                      const int nb = writeBusCaptureToFiles();
                      juce::Logger::writeToLog ("bus capture write: " + juce::String (nb) + " files, frames=" + juce::String (busCaptureFrames.load()));
                  }
        }

        playing.store (p);
    }

    bool isPlaying() const            { return playing.load(); }
    float getOutPeak() const { return outPeak.load(); }
    juce::int64 getLastAudioMs() const { return lastAudioMs.load(); }
    int getStatusBlocks() const { return statusBlocks; }
    std::atomic<bool> playheadLogging { false };   // --playhead-trace：记录插件是否来问时间
    int  getNumOutputBuses() const    { return numBuses.load(); }
    double getSampleRate() const      { return sampleRate.load(); }
    float getBusPeak (int i) const
    {
        return (i >= 0 && i < kMaxBuses) ? busPeak[(size_t) i].load() : 0.0f;
    }
    float getChannelPeak (int ch) const
    {
        return (ch >= 0 && ch < 32) ? channelPeak[(size_t) ch].load() : 0.0f;
    }
    void setMonitorBus (int b)  { monitorBus.store (juce::jlimit (0, kMaxBuses - 1, b)); }
    int  getMonitorBus() const  { return monitorBus.load(); }
    void setSamplePosSeconds (double s) { samplePos.store ((juce::int64) (s * juce::jmax (1.0, (double) sampleRate.load()))); }
    double getSeconds() const
    {
        const auto sr = sampleRate.load();
        return sr > 0 ? (double) samplePos.load() / sr : 0.0;
    }

    double getBpm() const { return bpm.load(); }

    //------------------------------------------------------------------
    // AudioPlayHead：给插件报时间，SV 才会跟着宿主走
    juce::Optional<PositionInfo> getPosition() const override
    {
        // 排障用：确认插件真的在问时间（每 ~2 秒写一行，音频线程里少量 IO 可接受）
        if (playheadLogging)
        {
            static std::atomic<int> calls { 0 };
            const int n = ++calls;
            if (n % 200 == 1)
                dbg ("playhead asked #" + juce::String (n)
                     + " playing=" + juce::String ((int) playing.load())
                     + " ppq=" + juce::String (ppq.load(), 3)
                     + " t=" + juce::String (getSeconds(), 2));
        }

        PositionInfo info;
        info.setIsPlaying (playing.load());
        info.setBpm (bpm.load());
        info.setPpqPosition (ppq.load());
        info.setTimeInSamples (samplePos.load());
        info.setTimeSignature (AudioPlayHead::TimeSignature { 4, 4 });
        return info;
    }

    //------------------------------------------------------------------
    void audioDeviceAboutToStart (juce::AudioIODevice* dev) override
    {
        const auto sr = dev->getCurrentSampleRate();
        const auto bs = dev->getCurrentBufferSizeSamples();
        sampleRate.store (sr > 0 ? sr : 44100.0);
        blockSize = juce::jmax (64, bs);

        if (plugin != nullptr)
        {
            applyBusLayout (*plugin, monoBuses);
            numBuses.store (plugin->getBusCount (false));
            applyVmAutos();

        const int totalCh = juce::jmax (2, plugin->getTotalNumOutputChannels());
            buffer.setSize (totalCh, blockSize, false, true, true);

            plugin->setRateAndBufferSizeDetails (sampleRate.load(), blockSize);
            plugin->prepareToPlay (sampleRate.load(), blockSize);

            if (instrument != nullptr)
            {
                instrument->setRateAndBufferSizeDetails (sampleRate.load(), blockSize);
                instrument->prepareToPlay (sampleRate.load(), blockSize);
            }

            dbg ("audio start: sr=" + juce::String (sampleRate.load())
                 + " bs=" + juce::String (blockSize)
                 + " buses=" + juce::String (numBuses.load())
                 + " totalOut=" + juce::String (totalCh));
        }
    }

    void audioDeviceStopped() override
    {
        if (plugin != nullptr) plugin->releaseResources();
    }

    void audioDeviceIOCallbackWithContext (const float* const* inputChannelData, int numInputChannels,
                                           float* const* outputChannelData, int numOutputChannels,
                                           int numSamples,
                                           const juce::AudioIODeviceCallbackContext&) override
    {
        juce::ignoreUnused (inputChannelData, numInputChannels);

        for (int ch = 0; ch < numOutputChannels; ++ch)
            if (outputChannelData[ch] != nullptr)
                juce::FloatVectorOperations::clear (outputChannelData[ch], numSamples);

        if (plugin == nullptr) return;

        // transport：先推进时间，再渲染（插件这拍看到的是本拍起点）
        if (playing.load())
        {
            const auto sr = sampleRate.load();
            const auto pos = samplePos.load();
            ppq.store (sr > 0 ? (double) pos * bpm.load() / (60.0 * sr) : 0.0);
        }

        const int totalCh = juce::jmax (2, plugin->getTotalNumOutputChannels());
        if (buffer.getNumChannels() < totalCh || buffer.getNumSamples() < numSamples)
            buffer.setSize (totalCh, juce::jmax (numSamples, blockSize), false, true, true);

        buffer.clear();
        juce::MidiBuffer midi;
        plugin->processBlock (buffer, midi);

        // 逐总线取峰值（每总线 = 2 通道）
        const int busCount = juce::jmin (kMaxBuses, plugin->getBusCount (false));
        numBuses.store (busCount);

        for (int b = 0; b < busCount; ++b)
        {
            float peak = 0.0f;
            for (int c = b * 2; c < juce::jmin (buffer.getNumChannels(), b * 2 + 2); ++c)
                peak = juce::jmax (peak, buffer.getMagnitude (c, 0, numSamples));

            auto& slot = busPeak[(size_t) b];
            const float prev = slot.load();
            slot.store (juce::jmax (peak, prev * 0.85f));   // 轻微回落，肉眼跟得上
        }

        for (int b = busCount; b < kMaxBuses; ++b)
            busPeak[(size_t) b].store (busPeak[(size_t) b].load() * 0.85f);

        // 原始 32 通道（验证 SV 到底往哪几路写）
        for (int ch = 0; ch < 32; ++ch)
        {
            float peak = 0.0f;
            if (ch < buffer.getNumChannels())
                peak = buffer.getMagnitude (ch, 0, numSamples);
            channelPeak[(size_t) ch].store (juce::jmax (peak, channelPeak[(size_t) ch].load() * 0.85f));
        }

        // ---- 宿主侧混音：bus → track 映射、逐轨 gain/mute/solo、逐轨电平 ----
        if (masterBuffer.getNumSamples() < numSamples)
            masterBuffer.setSize (2, juce::jmax (numSamples, blockSize), false, true, true);

        masterBuffer.clear (0, numSamples);

        const bool solo = anySolo();

        for (int t = 0; t < kMaxTracks; ++t)
            trackPeak[(size_t) t].store (trackPeak[(size_t) t].load() * 0.85f);

        applyVmAutos();   // [2026-12-22] VM 自动化 → 插件参数（每个音频块按当前 blick 设值）
        // ── 自动混音：per-track DSP（EQ / 压缩）先各轨处理，再进主混 ──
        bool dspTrackActive[kMaxTracks] = {};
        for (int td = 0; td < kMaxTracks; ++td)
        {
            auto& d = trackDsp[td];
            if (! (d.eqOn || d.compOn || trackFxCount[(size_t) td].load() > 0)) continue;
            const bool tdMuted = trackMute[(size_t) td].load() || (solo && ! trackSolo[(size_t) td].load());
            if (tdMuted) continue;
            if (trackDspBuf.getNumSamples() < numSamples) trackDspBuf.setSize (2, juce::jmax (numSamples, blockSize), false, true, true);
            trackDspBuf.clear (0, numSamples);
            for (int b = 0; b < busCount; ++b)
            {
                if (busToTrack[(size_t) b].load() != td) continue;
                for (int ch = 0; ch < 2; ++ch)
                {
                    const int srcCh = b * 2 + ch;
                    if (srcCh < buffer.getNumChannels()) trackDspBuf.addFrom (ch, 0, buffer, srcCh, 0, numSamples, 1.0f);
                }
            }
            processTrackDsp (td, trackDspBuf, numSamples);
            {
                const int nfx = trackFxCount[(size_t) td].load();
                for (int fx = 0; fx < nfx; ++fx)
                {
                    auto* fxi = trackFx[(size_t) td][fx].load();
                    if (fxi == nullptr) continue;
                    juce::MidiBuffer fxm;
            {
                const int sc = sidechainSrc[(size_t) td].load();
                const int inB = fxi->getBusCount (true);
                if (sc >= 0 && inB >= 2)
                {
                    const int nch = juce::jmax (fxi->getTotalNumInputChannels(), fxi->getTotalNumOutputChannels());
                    if (fxScBuf.getNumChannels() < nch || fxScBuf.getNumSamples() < numSamples) fxScBuf.setSize (juce::jmax (4, nch), juce::jmax (numSamples, blockSize), false, true, true);
                    fxScBuf.clear (0, numSamples);
                    for (int ch = 0; ch < 2 && ch < fxScBuf.getNumChannels(); ++ch) fxScBuf.copyFrom (ch, 0, trackDspBuf, ch, 0, numSamples);
                    for (int b = 0; b < busCount; ++b)
                    {
                        if (busToTrack[(size_t) b].load() != sc) continue;
                        for (int ch = 0; ch < 2; ++ch)
                        {
                            const int srcCh = b * 2 + ch, dstCh = 2 + ch;
                            if (srcCh < buffer.getNumChannels() && dstCh < fxScBuf.getNumChannels()) fxScBuf.addFrom (dstCh, 0, buffer, srcCh, 0, numSamples, 1.0f);
                        }
                    }
                    fxi->processBlock (fxScBuf, fxm);
                    for (int ch = 0; ch < 2 && ch < fxScBuf.getNumChannels(); ++ch) trackDspBuf.copyFrom (ch, 0, fxScBuf, ch, 0, numSamples);
                }
                else fxi->processBlock (trackDspBuf, fxm);
                }
            }
            }

            const float g2 = trackGain[(size_t) td].load();
            const float p2 = trackPan[(size_t) td].load();
            for (int ch = 0; ch < 2; ++ch) masterBuffer.addFrom (ch, 0, trackDspBuf, ch, 0, numSamples, g2 * (ch == 0 ? juce::jmin (1.0f, 1.0f - p2) : juce::jmin (1.0f, 1.0f + p2)));
            dspTrackActive[td] = true;
        }

        for (int b = 0; b < busCount; ++b)
        {
            const int track = busToTrack[(size_t) b].load();
            if (track < 0) continue;   // 这条总线不接入任何轨
            if (dspTrackActive[track]) continue;   // 该轨已由 per-track DSP 通路混入

            const float busLvl = busPeak[(size_t) b].load();

            if (busLvl > trackPeak[(size_t) track].load())
                trackPeak[(size_t) track].store (busLvl);

            const bool muted = trackMute[(size_t) track].load() || (solo && ! trackSolo[(size_t) track].load());
            if (muted) continue;

            const float gain = trackGain[(size_t) track].load();
            const float pn = trackPan[(size_t) track].load();
            for (int ch = 0; ch < 2; ++ch)
            {
                const int srcCh = b * 2 + ch;
                if (srcCh < buffer.getNumChannels())
                    masterBuffer.addFrom (ch, 0, buffer, srcCh, 0, numSamples, gain * (ch == 0 ? juce::jmin (1.0f, 1.0f - pn) : juce::jmin (1.0f, 1.0f + pn)));
            }
        }

        // ---- 乐器槽：MIDI 驱动（先用"播放即弹测试音"验证链路）----
        if (instrument != nullptr && playing.load())
        {
            const int instCh = juce::jmax (2, instrument->getTotalNumOutputChannels());
            if (instrumentBuffer.getNumChannels() < instCh || instrumentBuffer.getNumSamples() < numSamples)
                instrumentBuffer.setSize (instCh, juce::jmax (numSamples, blockSize), false, true, true);

            instrumentBuffer.clear();
            juce::MidiBuffer midi;

            const auto pos = samplePos.load();
            const auto sr  = (juce::int64) juce::jmax (1.0, sampleRate.load());
            const auto phase = pos % (sr * 3);

            if (instrumentMidiOn.load() && phase == 0)
            {
                midi.addEvent (juce::MidiMessage::noteOn (1, testNote, (juce::uint8) 100), 0);
                noteOnSample = pos;
            }
            else if (noteOnSample >= 0 && pos - noteOnSample >= sr)
            {
                midi.addEvent (juce::MidiMessage::noteOff (1, testNote), 0);
                noteOnSample = -1;
            }

            instrument->processBlock (instrumentBuffer, midi);

            for (int ch = 0; ch < 2; ++ch)
                if (ch < instrumentBuffer.getNumChannels())
                    masterBuffer.addFrom (ch, 0, instrumentBuffer, ch, 0, numSamples, instrumentGain);
        }

        if (masterGain.load() != 1.0f) masterBuffer.applyGain (0, numSamples, masterGain.load());
        // [2026-12-21] 状态灯心跳：SVDaw 在跑 + 最近电平 → orb 读 %USERPROFILE%\.dsh-akdagent\svdaw-status.json
        {
            float pk = 0.0f;
            for (int ch = 0; ch < masterBuffer.getNumChannels(); ++ch) pk = juce::jmax (pk, masterBuffer.getMagnitude (ch, 0, numSamples));
            outPeak.store (pk);
            const juce::int64 nowMs = juce::Time::currentTimeMillis();
            lastAudioMs.store (nowMs);
            if (nowMs - lastStatusMs > 400)
            {
                lastStatusMs = nowMs;
                const juce::File sf (juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory().getChildFile ("svdaw-status.json"));
                sf.getParentDirectory().createDirectory();
                const juce::String js = "{\"t\":" + juce::String (nowMs) + ",\"pid\":" + juce::String ((int) ::GetCurrentProcessId()) + ",\"peak\":" + juce::String (pk, 5) + ",\"blocks\":" + juce::String (statusBlocks) + "}";
                sf.deleteFile();
                { juce::FileOutputStream os (sf); if (os.openedOk()) os.writeText (js, false, false, "\n"); }
            }
            statusBlocks++;
        }

        // ---- 录制：把主混音写进 captureBuf（导出通道）----
        if (captureArmed.load())
        {
            const int n = juce::jmin (numSamples, captureBuf.getNumSamples() - captureFrames.load());
            if (n > 0)
            {
                for (int c = 0; c < 2 && c < captureBuf.getNumChannels(); ++c)
                    captureBuf.copyFrom (c, captureFrames.load(), masterBuffer, c, 0, n);
                const int f = captureFrames.load() + n;
                captureFrames.store (f);
                if (f >= captureBuf.getNumSamples()) captureArmed.store (false);
            }
        }

        // [AKDAGENT 2026-12-17] per-bus 录制：每条总线（= SV 的一轨）各录一份
          if (captureArmed.load())
          {
              const int bf = busCaptureFrames.load();
              const int bn = juce::jmin (numSamples, busCaptureBuf[0].getNumSamples() - bf);
              if (bn > 0)
              {
                  for (int b = 0; b < juce::jmin (busCount, kBusCaptureMax); ++b)
                {
                    if (captureBusSel >= 0 && b != captureBusSel) continue;
                    for (int c = 0; c < 2; ++c)
                    {
                        const int src = b * 2 + c;
                        if (src < buffer.getNumChannels())
                            busCaptureBuf[b].copyFrom (c, bf, buffer, src, 0, bn);
                    }
                }
                busCaptureFrames.store (bf + bn);
              }
          }

          // 送到声卡
        // ⚠️ 静音导出：录制期间抓的是 masterBuffer（已在上方写入 captureBuf），
        //    但可以要求"录得到、放不出声"（--silent-capture）——
        //    此时把【送声卡的副本】清零，录制内容完全不受影响。
        const bool muteOut = muteOutputWhileCapturing && captureArmed.load();
        for (int ch = 0; ch < juce::jmin (2, numOutputChannels); ++ch)
            if (outputChannelData[ch] != nullptr)
            {
                if (muteOut)
                    juce::FloatVectorOperations::clear (outputChannelData[ch], numSamples);
                else
                    juce::FloatVectorOperations::copy (outputChannelData[ch],
                                                       masterBuffer.getReadPointer (ch),
                                                       numSamples);
            }

        if (playing.load()) samplePos.store (samplePos.load() + numSamples);
    }

private:
    juce::AudioPluginInstance* plugin = nullptr;

    juce::AudioBuffer<float> buffer;
    int blockSize = 512;

    // ---- 录制：主混音录进内存，停止播放时自动写 WAV（导出通道）----
    // [AKDAGENT 2026-12-17] per-bus 录制：每条总线（= SV 的一轨）各录一份 → 看 1、2 轨有没有声音
      static constexpr int kBusCaptureMax = 16;
      juce::AudioBuffer<float> busCaptureBuf [kBusCaptureMax];
      std::atomic<int> busCaptureFrames { 0 };
      juce::AudioBuffer<float> captureBuf;
    std::atomic<int>  captureFrames { 0 };
    std::atomic<bool> captureArmed  { false };
public:
    int captureSecs = 120;                                  // --capture-secs：录制上限（秒）
    int captureBusSel = -1;   // --capture-bus N：只录第 N 条总线（1 起）；-1=全录
    void setCaptureBus (int b) { captureBusSel = b; }
    void setCaptureSecs (int s) { captureSecs = juce::jlimit (1, 600, s); }
private:
    std::atomic<bool> muteOutputWhileCapturing { false };   // --silent-capture

public:
    void armCapture (int seconds)
    {
        const int sr = juce::jmax (8000, (int) sampleRate.load());
        const int n  = juce::jlimit (1, 1800, seconds) * sr;
        captureBuf.setSize (2, n, false, true, false);
        captureBuf.clear();
        captureFrames.store (0);
        // [AKDAGENT 2026-12-17] per-bus 录制缓冲（上限 30s）
          { const int busN = juce::jmin (juce::jlimit (1, 120, seconds), 30) * sr; for (int b = 0; b < kBusCaptureMax; ++b) { busCaptureBuf[b].setSize (2, busN, false, true, false); busCaptureBuf[b].clear(); } busCaptureFrames.store (0); }
          captureArmed.store (true);
    }

    void disarmCapture() { captureArmed.store (false); }
    int  getCaptureFrames() const { return captureFrames.load(); }

    juce::File captureOutFile;   // 导出音频：写到这里（空=默认 svdaw-capture.wav）
    juce::File getCaptureFile() const
    {
        if (captureOutFile.getFullPathName().isNotEmpty()) return captureOutFile;
        return juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                   .getSiblingFile ("svdaw-capture.wav");
    }

    bool writeCaptureToFile()
    {
        const int n = captureFrames.load();
        if (n <= 0) return false;
        auto f = getCaptureFile();
        f.deleteFile();
        juce::WavAudioFormat wav;
        std::unique_ptr<juce::FileOutputStream> os (f.createOutputStream());
        if (os == nullptr) return false;
        std::unique_ptr<juce::AudioFormatWriter> w (
            wav.createWriterFor (os.get(),
                                 (double) juce::jmax (8000, (int) sampleRate.load()),
                                 2, 24, {}, 0));
        if (w == nullptr) return false;
        os.release();
        return w->writeFromAudioSampleBuffer (captureBuf, 0, n);
    }

      juce::File getBusCaptureFile (int b) const
      {
          auto base = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getSiblingFile ("svdaw-bus-" + juce::String (b + 1).paddedLeft ('0', 2));
          return base.withFileExtension ("wav");
      }

      bool renderOfflineRange (double fromSec, double toSec, int busSel)
    {
        if (plugin == nullptr) return false;
        const double sr = juce::jmax (1.0, (double) sampleRate.load());
        const int block = juce::jmax (1, blockSize);
        const juce::int64 startS = (juce::int64) (fromSec * sr);
        const juce::int64 endS   = (juce::int64) (toSec * sr);
        if (endS <= startS) return false;
        const int total = (int) (endS - startS);
        const int busCount = juce::jmin (kMaxBuses, plugin->getBusCount (false));
        if (busCount <= 0) return false;
        const int totalCh = juce::jmax (2, plugin->getTotalNumOutputChannels());
        plugin->prepareToPlay (sr, block);
        const bool wasPlaying = playing.load();
        const juce::int64 savedPos = samplePos.load();
        playing.store (true);
        samplePos.store (startS);
        juce::AudioBuffer<float> buf (totalCh, block);
        std::vector<juce::AudioBuffer<float>> outs ((size_t) busCount);
        for (int b = 0; b < busCount; ++b) outs[(size_t) b].setSize (2, total);
        for (int done = 0; done < total; )
        {
            const int nS = juce::jmin (block, total - done);
            ppq.store ((double) samplePos.load() * bpm.load() / (60.0 * sr));
            buf.clear();
            juce::MidiBuffer midi;
            plugin->processBlock (buf, midi);
            for (int b = 0; b < busCount; ++b)
                for (int c = 0; c < 2; ++c)
                { const int src = b * 2 + c; if (src < buf.getNumChannels()) outs[(size_t) b].copyFrom (c, done, buf, src, 0, nS); }
            samplePos.store (samplePos.load() + nS);
            done += nS;
        }
        playing.store (wasPlaying);
        samplePos.store (savedPos);
        auto dir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
        int written = 0;
        for (int b = 0; b < busCount; ++b)
        {
            if (busSel >= 0 && b != busSel) continue;
            auto f = dir.getChildFile ("svdaw-offline-bus-" + juce::String (b + 1).paddedLeft ('0', 2) + "_" + juce::String (juce::roundToInt (fromSec)) + "-" + juce::String (juce::roundToInt (toSec)) + ".wav");
            f.deleteFile();
            juce::WavAudioFormat wav;
            std::unique_ptr<juce::FileOutputStream> os (f.createOutputStream());
            if (os == nullptr) continue;
            std::unique_ptr<juce::AudioFormatWriter> w (wav.createWriterFor (os.get(), sr, 2, 24, {}, 0));
            if (w == nullptr) continue;
            os.release();
            if (w->writeFromAudioSampleBuffer (outs[(size_t) b], 0, total)) written++;
        }
        dbg ("offline render " + juce::String (fromSec, 2) + "-" + juce::String (toSec, 2) + "s buses=" + juce::String (busCount) + " sel=" + juce::String (busSel) + " written=" + juce::String (written));
        return written > 0;
    }

    int writeBusCaptureToFiles()
      {
          const int n = busCaptureFrames.load();
          if (n <= 0) return 0;
          int okCount = 0;
          for (int b = 0; b < kBusCaptureMax; ++b)
        {
            if (captureBusSel >= 0 && b != captureBusSel) continue;
              auto f = getBusCaptureFile (b);
              f.deleteFile();
              juce::WavAudioFormat wav;
              std::unique_ptr<juce::FileOutputStream> os (f.createOutputStream());
              if (os == nullptr) continue;
              std::unique_ptr<juce::AudioFormatWriter> w (wav.createWriterFor (os.get(), (double) juce::jmax (8000, (int) sampleRate.load()), 2, 24, {}, 0));
              if (w == nullptr) continue;
              os.release();
              if (w->writeFromAudioSampleBuffer (busCaptureBuf[b], 0, n)) okCount++;
          }
          return okCount;
      }


public:
    // [2026-12-22] VM 自动化：vocalMode_<插件>_<参数> 的 points 数组 → 播放时驱动插件参数
    struct VmAuto { juce::AudioProcessorParameter* param = nullptr; juce::String name; std::vector<double> pts; int track = -1; };
    std::vector<VmAuto> vmAutos;
    juce::SpinLock vmAutoLock;
    std::atomic<double> vmBlickOverride { -1.0 };   // >=0: 用 SV 自己的播放头（SV2 界面里点播放时宿主 playing 一直是 0）
    void applyVmAutos()
    {
        const juce::SpinLock::ScopedTryLockType vmAutoTryLock (vmAutoLock);
        if (! vmAutoTryLock.isLocked()) return;
        if (vmAutos.empty()) return;
        const double sr = sampleRate.load(); const double bpmNow = bpm.load();
        const double sec = sr > 0 ? (double) samplePos.load() / sr : 0.0;
        const double ov = vmBlickOverride.load();
        const double blick = ov >= 0.0 ? ov : sec * bpmNow / 60.0 * 705600000.0;
        for (auto& au : vmAutos)
        {
            if (au.param == nullptr || au.pts.size() < 2) continue;
            const int n = (int) au.pts.size();
            double v = au.pts[n - 1];
            if (blick <= au.pts[0]) v = au.pts[1];
            else if (blick >= au.pts[n - 2]) v = au.pts[n - 1];
            else for (int i = 0; i + 3 < n; i += 2)
                if (blick >= au.pts[i] && blick <= au.pts[i + 2])
                { const double t0 = au.pts[i], v0 = au.pts[i + 1], t1 = au.pts[i + 2], v1 = au.pts[i + 3];
                  v = t1 > t0 ? v0 + (v1 - v0) * (blick - t0) / (t1 - t0) : v1; break; }
            { static std::atomic<int> vmDbgTick { 0 }; if ((++vmDbgTick % 300) == 1) dbg ("vm apply: n=" + juce::String ((int) vmAutos.size()) + " blick=" + juce::String ((juce::int64) blick) + " v=" + juce::String (v, 2) + " name=" + au.name + " playing=" + juce::String ((int) playing.load())); }
            au.param->setValueNotifyingHost ((float) juce::jlimit (0.0, 1.0, v / 150.0));
        }
    }

    // ---- 乐器槽（里程碑 4 第一步）----
    //   额外一个插件实例，由 MIDI 驱动，输出并入主混音。
    //   先用"播放即弹一个测试音"验证链路，之后换成 .svp 的音符表。
    juce::AudioPluginInstance* instrument = nullptr;   // 非拥有
    static constexpr int kMaxFxChain = 8;
    std::atomic<juce::AudioPluginInstance*> trackFx[32][kMaxFxChain] {};
    std::atomic<int> trackFxCount[32] {};
    void addTrackFx (int t, juce::AudioPluginInstance* p) { if (t >= 0 && t < 32) { const int n = trackFxCount[(size_t) t].load(); if (n < kMaxFxChain) { trackFx[(size_t) t][n].store (p); trackFxCount[(size_t) t].store (n + 1); } } }
    void setTrackFxAt (int t, int i, juce::AudioPluginInstance* p) { if (t >= 0 && t < 32 && i >= 0 && i < kMaxFxChain) { trackFx[(size_t) t][i].store (p); int c = (int) trackFxCount[(size_t) t].load(); while (c < i + 1) { if (trackFxCount[(size_t) t].compare_exchange_weak (c, i + 1)) break; } } }   // 🆕 每轨 VST3 效果（非拥有；owner 在 MainComponent）
    juce::AudioBuffer<float> instrumentBuffer;
    juce::int64 noteOnSample = -1;
    int testNote = 60;
    float instrumentGain = 0.6f;
    std::atomic<bool> instrumentMidiOn { false };

private:

    std::atomic<double> sampleRate { 44100.0 };
    std::atomic<double> bpm { 120.0 };
    std::atomic<juce::int64> samplePos { 0 };
    std::atomic<double> ppq { 0.0 };
    std::atomic<bool> playing { false };
    std::atomic<int> numBuses { 0 };
    std::array<std::atomic<float>, (size_t) kMaxBuses> busPeak {};
    std::array<std::atomic<float>, 32> channelPeak {};   // 32 个原始通道（验证 SV 到底填哪几路）
    std::atomic<int> monitorBus { 0 };                   // 把哪条总线送到声卡

public:
    //==========================================================================
    // 宿主侧路由（对应 FL 的 Processing → Connections 页）
    //   bus -> track 映射（默认 1:1），每轨 gain/mute/solo、每轨电平
    //==========================================================================
    static constexpr int kMaxTracks = 32;   // 16 条 SV 总线 + 乐器/空轨的位置

    void setBusToTrack (int bus, int track)
    {
        if (bus < 0 || bus >= kMaxBuses) return;
        busToTrack[(size_t) bus].store (juce::jlimit (-1, kMaxTracks - 1, track));
    }
    int getBusToTrack (int bus) const
    {
        return (bus >= 0 && bus < kMaxBuses) ? busToTrack[(size_t) bus].load() : 0;
    }
    void autoMap()   { for (int i = 0; i < kMaxBuses; ++i) busToTrack[(size_t) i].store (i % kMaxTracks); }
    void resetMap()  { for (int i = 0; i < kMaxBuses; ++i) busToTrack[(size_t) i].store (-1); }

    void setTrackMute (int t, bool m)  { if (t >= 0 && t < kMaxTracks) trackMute[(size_t) t].store (m); }
    bool getTrackMute (int t) const    { return (t >= 0 && t < kMaxTracks) ? trackMute[(size_t) t].load() : false; }
    void setTrackSolo (int t, bool s)  { if (t >= 0 && t < kMaxTracks) trackSolo[(size_t) t].store (s); }
    bool getTrackSolo (int t) const    { return (t >= 0 && t < kMaxTracks) ? trackSolo[(size_t) t].load() : false; }
    void setSidechainSource (int t, int src) { if (t >= 0 && t < kMaxTracks) sidechainSrc[(size_t) t].store (src); }
    int getSidechainSource (int t) const { return (t >= 0 && t < kMaxTracks) ? sidechainSrc[(size_t) t].load() : -1; }
    void setTrackPan (int t, float p) { if (t >= 0 && t < kMaxTracks) trackPan[(size_t) t].store (juce::jlimit (-1.0f, 1.0f, p)); }
    float getTrackPan (int t) const { return (t >= 0 && t < kMaxTracks) ? trackPan[(size_t) t].load() : 0.0f; }
    void setTrackGainDb (int t, float db)
    {
        if (t >= 0 && t < kMaxTracks) trackGain[(size_t) t].store (juce::Decibels::decibelsToGain (db));
    }
    float getTrackGainDb (int t) const
    {
        return (t >= 0 && t < kMaxTracks) ? juce::Decibels::gainToDecibels (trackGain[(size_t) t].load()) : 0.0f;
    }
    void setMasterGainDb (float db) { masterGain.store (juce::Decibels::decibelsToGain (db)); }
    float getTrackPeak (int t) const
    {
        return (t >= 0 && t < kMaxTracks) ? trackPeak[(size_t) t].load() : 0.0f;
    }
    bool anySolo() const
    {
        for (int t = 0; t < kMaxTracks; ++t)
            if (trackSolo[(size_t) t].load()) return true;
        return false;
    }

private:
    // ── 自动混音：per-track built-in DSP（peak EQ + compressor），CLI 参数量化 — 2026-12-19
    struct TrackDsp
    {
        bool eqOn = false;  float eqFreq = 300.0f, eqGainDb = 0.0f, eqQ = 1.0f;
        bool compOn = false; float compThresholdDb = -24.0f, compRatio = 2.0f;
        bool eqReady = false; float b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
        float z1[2] = {}, z2[2] = {}, env[2] = {};
    };
    TrackDsp trackDsp[kMaxTracks];
    juce::AudioBuffer<float> trackDspBuf;
    juce::AudioBuffer<float> fxScBuf;   // per-track VST 多总线缓冲（Stereo In + Side Chain）

public:
    void setTrackEq (int t, float f, float g, float q)
    { if (t >= 0 && t < kMaxTracks) { auto& d = trackDsp[t]; d.eqOn = true; d.eqFreq = f; d.eqGainDb = g; d.eqQ = q; d.eqReady = false; } }
    void setTrackComp (int t, float thrDb, float ratio)
    { if (t >= 0 && t < kMaxTracks) { auto& d = trackDsp[t]; d.compOn = true; d.compThresholdDb = thrDb; d.compRatio = juce::jmax (1.0f, ratio); } }

    void processTrackDsp (int t, juce::AudioBuffer<float>& buf, int numSamples)
    {
        auto& d = trackDsp[t];
        const double sr = sampleRate.load() > 0 ? sampleRate.load() : 48000.0;
        if (d.eqOn)
        {
            if (! d.eqReady)
            {
                const double w0 = 2.0 * juce::MathConstants<double>::pi * (double) d.eqFreq / sr;
                const double A  = std::pow (10.0, (double) d.eqGainDb / 40.0);
                const double alpha = std::sin (w0) / (2.0 * (double) juce::jmax (0.1f, d.eqQ));
                const double a0 = 1.0 + alpha / A;
                d.b0 = (float) ((1.0 + alpha * A) / a0);
                d.b1 = (float) (-2.0 * std::cos (w0) / a0);
                d.b2 = (float) ((1.0 - alpha * A) / a0);
                d.a1 = (float) (-2.0 * std::cos (w0) / a0);
                d.a2 = (float) ((1.0 - alpha / A) / a0);
                d.eqReady = true;
            }
            for (int ch = 0; ch < juce::jmin (2, buf.getNumChannels()); ++ch)
            {
                float* x = buf.getWritePointer (ch);
                float s1 = d.z1[ch], s2 = d.z2[ch];
                for (int i = 0; i < numSamples; ++i)
                {
                    const float in = x[i];
                    const float y = d.b0 * in + s1;
                    s1 = d.b1 * in - d.a1 * y + s2;
                    s2 = d.b2 * in - d.a2 * y;
                    x[i] = y;
                }
                d.z1[ch] = s1; d.z2[ch] = s2;
            }
        }
        if (d.compOn)
        {
            const float atk = (float) std::exp (-1.0 / (0.005 * sr));
            const float rel = (float) std::exp (-1.0 / (0.080 * sr));
            const float thr = std::pow (10.0f, d.compThresholdDb / 20.0f);
            for (int ch = 0; ch < juce::jmin (2, buf.getNumChannels()); ++ch)
            {
                float* x = buf.getWritePointer (ch);
                float e = d.env[ch];
                for (int i = 0; i < numSamples; ++i)
                {
                    const float a = std::fabs (x[i]);
                    e = (a > e) ? (atk * e + (1.0f - atk) * a) : (rel * e + (1.0f - rel) * a);
                    float g = 1.0f;
                    if (e > thr && e > 1e-9f) g = std::pow (e / thr, 1.0f / d.compRatio - 1.0f);
                    x[i] *= g;
                }
                d.env[ch] = e;
            }
        }
    }

private:
    std::array<std::atomic<int>,   (size_t) kMaxTracks> busToTrack {};
    std::array<std::atomic<float>, (size_t) kMaxTracks> trackPeak {};
    std::array<std::atomic<bool>,  (size_t) kMaxTracks> trackMute {};
    std::array<std::atomic<bool>,  (size_t) kMaxTracks> trackSolo {};
    std::array<std::atomic<float>, (size_t) kMaxTracks> trackGain {};
    std::array<std::atomic<float>, (size_t) kMaxTracks> trackPan {};
    std::array<std::atomic<int>, (size_t) kMaxTracks> sidechainSrc {};   // 侧链源轨 indeк（-1=无）   // -1 左 … +1 右
    juce::AudioBuffer<float> masterBuffer;
    std::atomic<float> masterGain { 1.0f };
    std::atomic<float> outPeak { 0.0f };
    std::atomic<juce::int64> lastAudioMs { 0 };
    juce::int64 lastStatusMs = 0;
    int statusBlocks = 0;

public:
    SvAudioEngine()
    {
        autoMap();
        for (int t = 0; t < kMaxTracks; ++t) trackGain[(size_t) t].store (1.0f);
        for (int t = 0; t < kMaxTracks; ++t) trackPan[(size_t) t].store (0.0f);
        for (int t = 0; t < kMaxTracks; ++t) sidechainSrc[(size_t) t].store (-1);
    }
};

//==============================================================================
// 16 路电平表
class MeterStrip final : public juce::Component,
                         private juce::Timer
{
public:
    explicit MeterStrip (SvAudioEngine& e) : engine (e) { startTimerHz (30); }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (SvColours::bg0);
        g.setColour (SvColours::bg2);
        g.fillRect (0, 0, getWidth(), 1);

        const int buses = juce::jlimit (1, SvAudioEngine::kMaxBuses, engine.getNumOutputBuses());
        const int gap = 6;
        const int slotW = juce::jmax (18, (getWidth() - gap * (buses + 1)) / buses);

        for (int i = 0; i < buses; ++i)
        {
            auto r = juce::Rectangle<int> (gap + i * (slotW + gap), 8, slotW, getHeight() - 26);

            g.setColour (SvColours::bg1);
            g.fillRect (r);

            const float peak = engine.getBusPeak (i);
            const float db = juce::Decibels::gainToDecibels (peak, -60.0f);
            const float norm = juce::jlimit (0.0f, 1.0f, (db + 60.0f) / 60.0f);

            if (norm > 0.001f)
            {
                auto fill = r;
                fill.removeFromTop ((int) ((1.0f - norm) * (float) r.getHeight()));

                // 低绿、中黄、顶红：跟 SV 的绿一致，但失真用红色警示
                auto colour = norm > 0.92f ? juce::Colour (0xffe05252)
                            : norm > 0.75f ? juce::Colour (0xffd8c24a)
                                           : SvColours::accent;
                g.setColour (colour);
                g.fillRect (fill);
            }

            g.setColour (SvColours::dim);
            g.setFont (juce::Font (10.0f));
            g.drawText (juce::String (i + 1), r.getX() - 2, getHeight() - 16, slotW + 4, 14,
                        juce::Justification::centred);
        }

        if (buses == 1 && engine.getNumOutputBuses() == 0)
        {
            g.setColour (SvColours::dim);
            g.setFont (juce::Font (11.0f));
            g.drawText (U8(u8"还没载入插件 / 没有输出总线"), getLocalBounds(), juce::Justification::centred);
        }
    }

    void timerCallback() override { if (isVisible()) repaint(); }

private:
    SvAudioEngine& engine;
};

//==============================================================================
// .svp 工程信息面板（里程碑 3：免桥读工程）
class SvpPanel final : public juce::Component
{
public:
    SvpPanel()
    {
        addAndMakeVisible (title);
        title.setText (U8(u8"工程（.svp）"), juce::dontSendNotification);
        title.setFont (juce::Font (14.0f, juce::Font::bold));
        title.setColour (juce::Label::textColourId, SvColours::text);

        addAndMakeVisible (text);
        text.setMultiLine (true);
        text.setReadOnly (true);
        text.setFont (juce::Font (juce::FontOptions (juce::Font::getDefaultMonospacedFontName(), 12.5f, juce::Font::plain)));
        text.setColour (juce::TextEditor::backgroundColourId, SvColours::bg1);
        text.setColour (juce::TextEditor::textColourId, SvColours::text);
        text.setColour (juce::TextEditor::outlineColourId, SvColours::border);
    }

    void setProject (const svp::Project& p, bool ok)
    {
        juce::String s;

        if (! ok)
        {
            s << U8(u8"读取失败：") << p.error << "\n\n" << p.file.getFullPathName();
            text.setText (s, false);
            return;
        }

        s << p.file.getFileName() << "\n"
          << U8(u8"速度 ") << juce::String (p.bpm, 2) << " BPM   "
          << U8(u8"拍号 ") << p.timesigNum << "/" << p.timesigDen << "\n"
          << U8(u8"轨道 ") << (int) p.tracks.size() << U8(u8" 条   音符 ") << p.totalNotes() << U8(u8" 个") << "\n"
          << juce::String::repeatedString ("-", 46) << "\n";

        for (auto& t : p.tracks)
        {
            s << t.name.paddedRight (' ', 10)
              << juce::String ((int) t.notes.size()).paddedLeft (' ', 5) << U8(u8" 音符");

            if (! t.source.isEmpty()) s << "  [" << t.source << "]";

            if (! t.notes.empty())
            {
                auto& n = t.notes.front();
                const double secs = n.onsetQ * 60.0 / juce::jmax (1.0, p.bpm);
                s << "\n      " << U8(u8"首音：") << (n.lyric.isNotEmpty() ? n.lyric : juce::String ("-"))
                  << "  MIDI " << n.pitch
                  << "  @ " << juce::String (secs, 2) << "s"
                  << "  (" << juce::String (n.onsetQ, 2) << U8(u8" 拍)");
            }
            s << "\n";
        }

        text.setText (s, false);
    }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (SvColours::bg0);
        g.setColour (SvColours::border);
        g.fillRect (0, 0, 1, getHeight());
    }

    void resized() override
    {
        auto r = getLocalBounds().reduced (8);
        title.setBounds (r.removeFromTop (22));
        r.removeFromTop (4);
        text.setBounds (r);
    }

private:
    juce::Label      title;
    juce::TextEditor text;
};

//==============================================================================
// 宿主侧路由面板（对应 FL 的 Processing → Connections 页）
class ConnectionsPanel final : public juce::Component,
                               private juce::Timer
{
public:
    explicit ConnectionsPanel (SvAudioEngine& e) : engine (e)
    {
        addAndMakeVisible (title);
        title.setText (U8(u8"连接：Output → 轨"), juce::dontSendNotification);
        title.setFont (juce::Font (14.0f, juce::Font::bold));
        title.setColour (juce::Label::textColourId, SvColours::text);

        addAndMakeVisible (autoBtn);
        addAndMakeVisible (resetBtn);
        autoBtn.onClick  = [this] { engine.autoMap();  refreshCombos(); };
        resetBtn.onClick = [this] { engine.resetMap(); refreshCombos(); };

        for (int i = 0; i < SvAudioEngine::kMaxBuses; ++i)
        {
            auto& c = combos[(size_t) i];
            addAndMakeVisible (c);
            c.addItem (U8(u8"— 不接入"), 1000);
            for (int t = 1; t <= SvAudioEngine::kMaxTracks; ++t)
                c.addItem (U8(u8"轨 ") + juce::String (t), t);

            const int cur = engine.getBusToTrack (i);
            c.setSelectedId (cur < 0 ? 1000 : cur + 1, juce::dontSendNotification);

            c.onChange = [this, i]
            {
                const int id = combos[(size_t) i].getSelectedId();
                engine.setBusToTrack (i, id == 1000 ? -1 : id - 1);
            };
        }

        startTimerHz (20);
    }

    void refreshCombos()
    {
        for (int i = 0; i < SvAudioEngine::kMaxBuses; ++i)
        {
            const int t = engine.getBusToTrack (i);
            combos[(size_t) i].setSelectedId (t < 0 ? 1000 : t + 1, juce::dontSendNotification);
        }
    }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (SvColours::bg0);
        g.setColour (SvColours::border);
        g.fillRect (0, 0, 1, getHeight());

        g.setFont (juce::Font (11.5f));
        for (int i = 0; i < SvAudioEngine::kMaxBuses; ++i)
        {
            auto row = rowRect (i);

            g.setColour (SvColours::dim);
            g.drawText (juce::String (i + 1) + ". Output " + juce::String (i + 1),
                        row.getX(), row.getY(), 150, row.getHeight(),
                        juce::Justification::centredLeft);

            // 电平（该总线经映射后的轨道电平）
            auto meter = juce::Rectangle<int> (row.getRight() - 150, row.getY() + 6, 140, row.getHeight() - 12);
            g.setColour (SvColours::bg1);
            g.fillRect (meter);

            const int track = engine.getBusToTrack (i);
            const float peak = engine.getTrackPeak (track);
            const float db = juce::Decibels::gainToDecibels (peak, -60.0f);
            const float norm = juce::jlimit (0.0f, 1.0f, (db + 60.0f) / 60.0f);
            if (norm > 0.001f)
            {
                auto fill = meter;
                fill.setWidth ((int) (norm * (float) meter.getWidth()));
                g.setColour (norm > 0.92f ? juce::Colour (0xffe05252)
                            : norm > 0.75f ? juce::Colour (0xffd8c24a) : SvColours::accent);
                g.fillRect (fill);
            }
        }
    }

    void resized() override
    {
        auto r = getLocalBounds().reduced (8);
        title.setBounds (r.removeFromTop (22));
        auto btnRow = r.removeFromTop (24);
        autoBtn.setBounds (btnRow.removeFromLeft (96));
        btnRow.removeFromLeft (6);
        resetBtn.setBounds (btnRow.removeFromLeft (72));
        r.removeFromTop (4);

        for (int i = 0; i < SvAudioEngine::kMaxBuses; ++i)
        {
            auto row = rowRect (i);
            combos[(size_t) i].setBounds (row.getX() + 152, row.getY() + 2, 56, row.getHeight() - 4);
        }
    }

private:
    juce::Rectangle<int> rowRect (int i) const
    {
        const int top = 8 + 22 + 24 + 4;
        return { 8, top + i * 26, juce::jmax (0, getWidth() - 16), 24 };
    }

    void timerCallback() override { if (isVisible()) repaint(); }

    SvAudioEngine& engine;
    juce::Label title;
    juce::TextButton autoBtn  { U8(u8"自动映射") };
    juce::TextButton resetBtn { U8(u8"重置") };
    std::array<juce::ComboBox, (size_t) SvAudioEngine::kMaxBuses> combos;
};

//==============================================================================
// 插件编辑器宿主（选中之后就显示这个）
class EditorHost final : public juce::Component
{
public:
    EditorHost()
    {
        addChildComponent (backBtn);   // [AKDAGENT 2026-12-17] hide backBtn ("← 重新选"): user asked to hide it
        backBtn.setVisible (false);
        backBtn.onClick = [this] { if (onBack) onBack(); };

        addAndMakeVisible (info);
        info.setFont (juce::Font (13.0f));
        info.setColour (juce::Label::textColourId, SvColours::dim);
    }

    std::function<void()> onBack;

    void setDetachedMode (bool b) { detachedMode = b; }

    void setPlugin (juce::AudioPluginInstance* inst, const PluginEntry& e)
    {
        info.setText (e.label + (e.version.isNotEmpty() ? ("   v" + e.version) : juce::String()),
                      juce::dontSendNotification);

        editor.reset (inst != nullptr ? inst->createEditorIfNeeded() : nullptr);
        if (editor != nullptr)
        {
            initialSize = { editor->getWidth(), editor->getHeight() };

            if (detachedMode)
            {
                // 独立顶层窗口：让插件编辑器拿到自己的 HWND + peer。
                // 有些插件的内嵌浏览器（SV2 的设置/面板）只在"编辑器是顶层窗口"时才初始化。
                struct EditorHolder final : juce::Component
                {
                    std::unique_ptr<juce::AudioProcessorEditor> ed;

                    void paint (juce::Graphics&) override {}
                    void resized() override { if (ed != nullptr) ed->setBounds (getLocalBounds()); }
                };

                auto holder = std::make_unique<EditorHolder>();
                holder->ed = std::move (editor);
                holder->setSize (juce::jmax (200, initialSize.x), juce::jmax (150, initialSize.y));

                detachedWindow = std::make_unique<juce::DocumentWindow> (
                    "Plugin Editor (detached)", SvColours::bg0, juce::DocumentWindow::allButtons);
                detachedWindow->setUsingNativeTitleBar (true);
                detachedWindow->setContentOwned (holder.release(), true);
                detachedWindow->centreWithSize (detachedWindow->getWidth(), detachedWindow->getHeight());
                detachedWindow->setVisible (true);
            }
            else
            {
                addAndMakeVisible (editor.get());
                editor->setBounds (getLocalBounds().withTrimmedTop (34));
            }
        }
        else
        {
            addAndMakeVisible (noEditor);
            noEditor.setText (U8(u8"这个插件没有编辑器"), juce::dontSendNotification);
        }
        resized();
    }

    juce::Point<int> editorPreferredSize() const { return initialSize; }

    void clearPlugin()
    {
        if (detachedWindow != nullptr) { detachedWindow.reset(); }   // 连同编辑器一起销毁

        if (editor != nullptr)
        {
            removeChildComponent (editor.get());   // 先脱离父组件，再删
            editor.reset();                        // 析构会通知插件 editorBeingDestroyed()
        }
        if (noEditor.isVisible()) noEditor.setVisible (false);
    }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (SvColours::bg0);
        g.setColour (SvColours::bg2);
        g.fillRect (0, 0, getWidth(), 34);
    }

    void resized() override
    {
        // [AKDAGENT 2026-12-17] 用户：上下栏全删 → 只留纯净的 SV 页面（editor 占满整块）
          if (editor != nullptr) editor->setBounds (getLocalBounds());
          if (noEditor.isVisible()) noEditor.setBounds (getLocalBounds());
    }

private:
    juce::TextButton backBtn { U8(u8"← 重新选") };
    juce::Label      info;
    juce::Label      noEditor;
    juce::Point<int> initialSize { 0, 0 };
    bool detachedMode = false;                              // --detached：编辑器放独立窗口
    std::unique_ptr<juce::DocumentWindow> detachedWindow;
    std::unique_ptr<juce::AudioProcessorEditor> editor;
};

//==============================================================================
// SV2 状态块里的「合并 / 分轨」开关（2026-11-15 实测解出）
//
//   svdaw-last-state.bin = "VC2!" + u32(xmlLen) + UTF-8 XML + 0x00
//     XML = <?xml …?><VST3PluginState><IComponent>…</IComponent></VST3PluginState>
//     <IComponent> 的文本 = JUCE 的 MemoryBlock::toBase64Encoding()
//        = "<字节数>." + 6bit 位流（LSB-first；旋转字母表 ".ABC…Zabc…z012…9+"，没有 '/'）
//     解出来的字节 = SV 自己的 JSON 文本 + NUL 填充 + "JUCEPrivateData" 尾巴，形如：
//        {"projectPath":"","projectContent":"<整个 .svp 的 JSON>",
//         "sessionConfiguration":{"channelLayout":536870929},"araBridgeEnabled":true}
//
//   channelLayout：0x20000011 = 仅输出总线（全部并到 Output 1）
//                  0x20000012 = 输出各音轨（第 N 轨 → 第 N 条总线）
//
// 这个函数只做一件事：把这个数字换成 layout，再把状态块原样装回去（长度可变）。
static bool patchStateChannelLayout (juce::MemoryBlock& state, juce::uint32 layout)
{
    const int size = (int) state.getSize();
    const auto* bytes = static_cast<const juce::uint8*> (state.getData());
    if (size < 16 || juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes), 4) != "VC2!")
        return false;

    juce::uint32 xmlLen = 0;
    std::memcpy (&xmlLen, bytes + 4, 4);
    if ((int) xmlLen <= 0 || (int) xmlLen > size - 8)
        return false;

    const juce::String xml = juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes + 8), (int) xmlLen);
    const int open  = xml.indexOf ("<IComponent>");
    const int close = xml.indexOf ("</IComponent>");
    if (open < 0 || close <= open)
        return false;

    juce::MemoryBlock blob;
    if (! blob.fromBase64Encoding (xml.substring (open + 12, close).removeCharacters ("\r\n\t ")))
        return false;

    const juce::String text = juce::String::fromUTF8 (static_cast<const char*> (blob.getData()),
                                                      (int) blob.getSize());
    const int key = text.indexOf ("\"channelLayout\":");
    if (key < 0)
        return false;

    int p = key + 16;
    while (p < text.length() && (text[p] == ' ' || text[p] == '\t')) ++p;
    const int numStart = p;
    while (p < text.length() && (text[p] == '-' || juce::CharacterFunctions::isDigit (text[p]))) ++p;
    if (p == numStart)
        return false;

    const juce::String newText = text.substring (0, numStart)
                                   + juce::String ((juce::int64) layout)
                                   + text.substring (p);

    const juce::String b64 = [&newText]
    {
        juce::MemoryBlock mb ((size_t) newText.getNumBytesAsUTF8() + 1);
        std::memcpy (mb.getData(), newText.toRawUTF8(), (size_t) newText.getNumBytesAsUTF8());
        mb.setSize ((size_t) newText.getNumBytesAsUTF8(), false);
        return mb.toBase64Encoding();
    }();

    const juce::String newXml = xml.substring (0, open + 12) + b64 + xml.substring (close);
    const int xmlBytes = newXml.getNumBytesAsUTF8();

    state.setSize ((size_t) xmlBytes + 9, false);
    auto* out = static_cast<char*> (state.getData());
    std::memcpy (out, "VC2!", 4);
    const juce::uint32 len32 = (juce::uint32) xmlBytes;
    std::memcpy (out + 4, &len32, 4);
    std::memcpy (out + 8, newXml.toRawUTF8(), (size_t) xmlBytes);
    out[8 + xmlBytes] = 0;
    return true;
}

    // [AKDAGENT 2026-12-17] read channelLayout from state block (decode only, no re-encode).
    static bool readStateChannelLayout (const juce::MemoryBlock& state, juce::uint32& outLayout)
    {
        const int size = (int) state.getSize();
        const auto* bytes = static_cast<const juce::uint8*> (state.getData());
        if (size < 16 || juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes), 4) != "VC2!")
            return false;
        juce::uint32 xmlLen = 0;
        std::memcpy (&xmlLen, bytes + 4, 4);
        if ((int) xmlLen <= 0 || (int) xmlLen > size - 8) return false;
        const juce::String xml = juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes + 8), (int) xmlLen);
        const int open = xml.indexOf ("<IComponent>");
        const int close = xml.indexOf ("</IComponent>");
        if (open < 0 || close <= open) return false;
        juce::MemoryBlock blob;
        if (! blob.fromBase64Encoding (xml.substring (open + 12, close).removeCharacters ("\r\n\t ")))
            return false;
        const juce::String text = juce::String::fromUTF8 (static_cast<const char*> (blob.getData()), (int) blob.getSize());
        const int key = text.indexOf ("\"channelLayout\":");
        if (key < 0) return false;
        int q = key + 16;
        while (q < text.length() && (text[q] == ' ' || text[q] == '\t')) ++q;
        const int numStart = q;
        while (q < text.length() && (text[q] == '-' || juce::CharacterFunctions::isDigit (text[q]))) ++q;
        if (q == numStart) return false;
        outLayout = (juce::uint32) text.substring (numStart, q).getLargeIntValue();
        return true;
    }

//==============================================================================
class MainComponent final : public juce::Component,
                            private juce::Timer
{
public:
    MainComponent()
    {
        addAndMakeVisible (chooser);
        addChildComponent (host);

        // 里程碑 2 的播放条 + 电平表（载入插件后才显示）
        addChildComponent (unhideBtn);
        unhideBtn.setColour (juce::TextButton::buttonColourId, SvColours::bg3);
        unhideBtn.onClick = [this] { if (g_forceUnhide != nullptr) g_forceUnhide(); };
        addChildComponent (playBtn);
        addChildComponent (rewindBtn);
        addChildComponent (timeLabel);
        addChildComponent (meters);
        addChildComponent (splitHint);
        splitHint.setText (U8(u8"⚠ 分轨提醒：SV 的设置 →「音频」→ 通道布局 选「各音轨」（不是「各音轨 - 合并」）—— 否则分轨出不来（给 LLM 听不到）"), juce::dontSendNotification);
        splitHint.setColour (juce::Label::textColourId, juce::Colour (0xffffd27f));
        splitHint.setFont (juce::Font (13.0f));

        // .svp 读取（里程碑 3：免桥）
        addChildComponent (svpBtn);
        addChildComponent (svpPanel);
        svpBtn.onClick = [this] { openSvpChooser(); };

        // 连接面板（宿主侧路由，对应 FL 的 Processing → Connections）
        addChildComponent (connBtn);
        addChildComponent (connPanel);
        connBtn.onClick = [this]
        {
            const bool show = ! connPanel.isVisible();
            connPanel.setVisible (show);
            if (show) svpPanel.setVisible (false);
            resized();
        };

        // [2026-12-22] 音频模式入口：混音台 / 保存工程 / 加载工程
        addChildComponent (mixerBtn);
        addChildComponent (saveBtn);
        addChildComponent (loadBtn);
        addChildComponent (plugBtn);
        plugBtn.onClick = [this] { showPluginMenu(); };
        mixerBtn.onClick = [this] { showMixerWindow(); };
        saveBtn.onClick  = [this] { saveProjectChooser(); };
        loadBtn.onClick  = [this] { loadProjectChooser(); };
        addChildComponent (hostPlayBtn);
        addChildComponent (exportAudioBtn);
        exportAudioBtn.onClick = [this] { exportAudioChooserOpen(); };
        hostPlayBtn.onClick = [this]
        {
            engine.setPlaying (! engine.isPlaying());
            const bool pl = engine.isPlaying();
            playBtn.setButtonText (pl ? U8(u8"⏸ 暂停") : U8(u8"▶ 播放"));
            hostPlayBtn.setButtonText (pl ? U8(u8"⏸ 暂停") : U8(u8"▶ 播放"));
        };

        playBtn.setColour (juce::TextButton::buttonColourId, SvColours::accent);
        playBtn.setColour (juce::TextButton::textColourOffId, SvColours::bg0);
        playBtn.onClick = [this]
        {
            engine.setPlaying (! engine.isPlaying());
            playBtn.setButtonText (engine.isPlaying() ? U8(u8"⏸ 暂停") : U8(u8"▶ 播放"));
        };

        rewindBtn.onClick = [this]
        {
            engine.setPlaying (false);
            playBtn.setButtonText (U8(u8"▶ 播放"));
        };

        timeLabel.setFont (juce::Font (12.0f));
        timeLabel.setColour (juce::Label::textColourId, SvColours::dim);
        timeLabel.setJustificationType (juce::Justification::centredLeft);

        startTimerHz (10);

        chooser.onRescan = [this] { startScan (true); };
        chooser.onLoad   = [this] (const PluginEntry& e) { loadPlugin (e); };
        host.onBack      = [this]
        {
            // ⚠️ 顺序要紧：编辑器属于插件实例，必须先销毁编辑器，再销毁实例
            //    （反了就 double-free / UAF —— 2026-11-14 点「重新选」闪退就是这条）
            saveStateNow();                 // 换插件前也存一份
            host.clearPlugin();
            if (instance != nullptr)
            {
                deviceManager.removeAudioCallback (&engine);
                deviceManager.closeAudioDevice();
                engine.detach();

                instance->releaseResources();
                instance.reset();
            }
            playBtn.setVisible (false);
            svpBtn.setVisible (false);
            connBtn.setVisible (false);
            connPanel.setVisible (false);
            svpPanel.setVisible (false);
            clearParamWatchers();
            insertEditorWins.clear();
            insertPlugins.clear();
            mixerBtn.setVisible (false);
            saveBtn.setVisible (false);
            loadBtn.setVisible (false);
            plugBtn.setVisible (false);
            hostPlayBtn.setVisible (false);
            exportAudioBtn.setVisible (false);
            rewindBtn.setVisible (false);
            timeLabel.setVisible (false);
            meters.setVisible (false);
            splitHint.setVisible (false);
            host.setVisible (false);
            chooser.setVisible (true);
            chooser.setBusy (false);
            resized();
        };

        juce::addDefaultFormatsToManager (formatManager);

        setSize (980, 620);
        // 默认优先 SV1（SV2 先停用；要回去用 --show-sv2）
        {
            auto pref = loadLastPluginPath();
            if (pref.isEmpty() || pref.containsIgnoreCase ("Studio 2"))
                pref = "C:\\Program Files\\Common Files\\VST3\\synthv-studio-plugin-x64.vst3";
            chooser.setPreferred (pref);
        }

        // 冒烟测试：--load <关键词> 直接载入匹配的插件
        if (auto args = juce::JUCEApplication::getInstance()->getCommandLineParameterArray(); args.size() > 0)
            for (int i = 0; i < args.size() - 1; ++i)
            {
                if (args[i] == "--load") autoLoadNeedle = args[i + 1];
                if (args[i] == "--svp")  svpArg = args[i + 1];
                if (args[i] == "--monitor-bus") monitorBusArg = args[i + 1].getIntValue();
                if (args[i] == "--no-restore") noRestore = true;
                if (args[i] == "--instrument") instrumentNeedle = args[i + 1];
                if (args[i] == "--state")      stateInPath  = args[i + 1];   // 还原用的状态块（只读）
                if (args[i] == "--save-state") stateOutPath = args[i + 1];   // 存状态到别处（不污染默认文件）
                if (args[i] == "--quit-after") quitAfterMs  = args[i + 1].getIntValue();
                if (args[i] == "--play-delay") playDelayMs  = args[i + 1].getIntValue();
                if (args[i] == "--play-restart") playRestartMs = args[i + 1].getIntValue();
            if (args[i] == "--play-from") playFromSec = args[i + 1].getDoubleValue();
            if (args[i] == "--capture-bus") engine.setCaptureBus (args[i + 1].getIntValue() - 1);
                if (args[i] == "--capture-secs") engine.setCaptureSecs (args[i + 1].getIntValue());
                if (args[i] == "--track-gain")   trackGainArg = args[i + 1];
                if (args[i] == "--master-gain") masterGainArg = args[i + 1].getFloatValue();
                if (args[i] == "--track-eq")   trackEqArg = args[i + 1];
                if (args[i] == "--track-comp") trackCompArg = args[i + 1];
                if (args[i] == "--track-vst")  trackVstArg = args[i + 1];
                if (args[i] == "--fx-set")    fxSetArg = args[i + 1];
            }
        for (auto& a : juce::JUCEApplication::getInstance()->getCommandLineParameterArray())
        {
            if (a == "--debug")       debugLog   = true;
            if (a == "--dump-params") dumpParams = true;
            if (a == "--show-sv2")    gShowSv2   = true;
            if (a == "--play")        autoPlay   = true;
            if (a == "--mix-dump") mixDumpArg = true;
            if (a == "--mix-project") { auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray(); int pi = pa.indexOf (a); if (pi >= 0 && pi + 1 < pa.size()) mixProjectArg = pa[pi + 1]; }
            if (a == "--offline-render") { auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray(); int pi = pa.indexOf (a); if (pi >= 0 && pi + 2 < pa.size()) { offlineFrom = pa[pi + 1].getDoubleValue(); offlineTo = pa[pi + 2].getDoubleValue(); } }
            if (a == "--offline-bus") { auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray(); int pi = pa.indexOf (a); if (pi >= 0 && pi + 1 < pa.size()) { auto ov = pa[pi + 1]; offlineBus = (ov == "all") ? -1 : ov.getIntValue() - 1; } }
            if (a == "--offline-delay") { auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray(); int pi = pa.indexOf (a); if (pi >= 0 && pi + 1 < pa.size()) offlineDelayMs = pa[pi + 1].getIntValue(); }
            if (a == "--silent-capture") silentCaptureArg = true;
            if (a == "--detached")    detachedEditor = true;
            if (a == "--mono-buses")  monoBusesArg   = true;
            if (a == "--relayout-after") { auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray(); int pi = pa.indexOf (a); if (pi >= 0 && pi + 1 < pa.size()) relayoutAfterMs = pa[pi + 1].getIntValue(); }
            if (a == "--instrument-midi") instrumentMidiArg = true;
            if (a == "--playhead-trace") playheadTraceArg = true;
            if (a == "--restore-early") restoreEarly = true;
            if (a == "--restore-late")  restoreLate  = true;
            if (a == "--restore-once")  { restoreEarly = false; restoreLate = true; }
            if (a == "--sv-layout")
            {
                auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray();
                int pi = pa.indexOf (a);
                if (pi >= 0 && pi + 1 < pa.size())
                {
                    auto v = pa[pi + 1].trim().toLowerCase();
                    if (v == "separate" || v == "split")  svLayoutValue = 0x20000012u;
                    else if (v == "merge" || v == "bus")  svLayoutValue = 0x20000011u;
                    else                                  svLayoutValue = (juce::uint32) v.getHexValue32();
                    dbg ("--sv-layout -> 0x" + juce::String::toHexString ((juce::int64) svLayoutValue));
                }
            }
            if (a == "--host-name")
            {
                // 假冒宿主名（SV2 的 FL 集成看着像按宿主名判断）；JUCE 那侧读 SVDAW_HOST_NAME
                auto pa = juce::JUCEApplicationBase::getCommandLineParameterArray();
                int pi = pa.indexOf (a);
                if (pi >= 0 && pi + 1 < pa.size())
                {
                    ::SetEnvironmentVariableA ("SVDAW_HOST_NAME", pa[pi + 1].toRawUTF8());
                    dbg ("host name spoof: " + pa[pi + 1]);
                }
            }
        }

        startScan (false);
    }

    ~MainComponent() override
    {
        saveStateNow();                     // 退出即存工程状态（约 1.8 MB）
        deviceManager.removeAudioCallback (&engine);
        deviceManager.closeAudioDevice();
        // 同样顺序：先编辑器、后实例
        host.clearPlugin();
        if (instance != nullptr) instance->releaseResources();
        instance.reset();
    }

    void paint (juce::Graphics& g) override { g.fillAll (SvColours::bg0); }

    void resized() override
    {
        auto r = getLocalBounds();
        chooser.setBounds (r);

        if (host.isVisible() && (transportVisible() || mixerBtn.isVisible()))
        {
            auto bottom = r.removeFromBottom (meters.isVisible() ? 104 : (splitHint.isVisible() ? 60 : 30));
            if (splitHint.isVisible()) splitHint.setBounds (bottom.removeFromTop (24).reduced (10, 0));
            auto row = bottom.removeFromTop (30).reduced (8, 3);

            // [2026-12-22] 右侧：音频模式入口（混音台 / 保存工程 / 加载工程）
            if (loadBtn.isVisible())  { loadBtn.setBounds (row.removeFromRight (96));  row.removeFromRight (6); }
            if (saveBtn.isVisible())  { saveBtn.setBounds (row.removeFromRight (96));  row.removeFromRight (6); }
            if (mixerBtn.isVisible()) { mixerBtn.setBounds (row.removeFromRight (80)); row.removeFromRight (6); }
            if (plugBtn.isVisible()) { plugBtn.setBounds (row.removeFromRight (64)); row.removeFromRight (6); }

            if (playBtn.isVisible())   { playBtn.setBounds (row.removeFromLeft (92));    row.removeFromLeft (6); }
            if (hostPlayBtn.isVisible()) { hostPlayBtn.setBounds (row.removeFromLeft (92)); row.removeFromLeft (6); }
            if (exportAudioBtn.isVisible()) { exportAudioBtn.setBounds (row.removeFromLeft (88)); row.removeFromLeft (6); }
            if (rewindBtn.isVisible()) { rewindBtn.setBounds (row.removeFromLeft (92));  row.removeFromLeft (6); }
            if (svpBtn.isVisible())    { svpBtn.setBounds (row.removeFromLeft (116));    row.removeFromLeft (6); }
            if (connBtn.isVisible())   { connBtn.setBounds (row.removeFromLeft (72));    row.removeFromLeft (6); }
            if (unhideBtn.isVisible()) { unhideBtn.setBounds (row.removeFromLeft (96));  row.removeFromLeft (12); }
            timeLabel.setBounds (row.removeFromLeft (160));
            meters.setBounds (bottom);

            if (connPanel.isVisible())
                connPanel.setBounds (r.removeFromRight (380));
            else if (svpPanel.isVisible())
                svpPanel.setBounds (r.removeFromRight (440));
            host.setBounds (r);
        }
        else
        {
            host.setBounds (r);
            meters.setBounds (r.removeFromBottom (0));
        }
    }

private:
    bool transportVisible() const { return playBtn.isVisible(); }
    int logTick = 0;

    void timerCallback() override
    {
        pollMixerCmd();
        { if (exportStopFrames > 0 && (juce::int64) engine.getCaptureFrames() >= exportStopFrames) { exportStopFrames = -1; engine.setPlaying (false); playBtn.setButtonText (U8(u8"▶ 播放")); hostPlayBtn.setButtonText (U8(u8"▶ 播放")); dbg ("audio export done: " + engine.captureOutFile.getFullPathName()); engine.captureOutFile = juce::File(); } }
        pollVmBridge();
        pollVmPlayhead();
        { static juce::int64 lastVmStateRead = 0; const juce::int64 nn = juce::Time::currentTimeMillis(); if (insertPlugins.size() > 0 && nn - lastVmStateRead > 1000) { lastVmStateRead = nn; refreshVmAutosFromState(); } }
        // [2026-12-21] SVDaw 存活心跳（audio 回调空闲时不跑 → 状态灯读不到文件）：每 ~400ms 写 svdaw-status.json
        {
            const juce::int64 nowMs = juce::Time::currentTimeMillis();
            static juce::int64 lastHb = 0;
            if (nowMs - lastHb > 400)
            {
                lastHb = nowMs;
                const float pk = (nowMs - engine.getLastAudioMs() < 1000) ? engine.getOutPeak() : 0.0f;
                const juce::File sf (juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory().getChildFile ("svdaw-status.json"));
                sf.getParentDirectory().createDirectory();
                                sf.deleteFile();
                bool wok = false, opened = false;
                juce::String sterr;
                { juce::FileOutputStream os (sf); opened = os.openedOk(); sterr = os.getStatus().getErrorMessage(); if (opened) wok = os.writeText ("{\"t\":" + juce::String (nowMs) + ",\"pid\":" + juce::String ((int) ::GetCurrentProcessId()) + ",\"peak\":" + juce::String (pk, 5) + ",\"blocks\":" + juce::String (engine.getStatusBlocks()) + "}", false, false, "\n"); }
                if (debugLog) dbg (juce::String ("hb dbg ") + " parentDir=" + juce::String ((int) sf.getParentDirectory().isDirectory()) + " opened=" + juce::String ((int) opened) + " wok=" + juce::String ((int) wok) + " err=" + sterr);
            }
        }
        // 排障：每 5 秒打一次 UI 状态，确认播放条/电平表是否真的在
        if (debugLog && ++logTick % 50 == 0)
            dbg ("ui: playVis=" + juce::String ((int) playBtn.isVisible())
                 + " playBounds=" + playBtn.getBounds().toString()
                 + " meters=" + meters.getBounds().toString()
                 + " host=" + host.getBounds().toString()
                 + " win=" + getBounds().toString()
                 + " playing=" + juce::String ((int) engine.isPlaying()));

        if (! playBtn.isVisible()) return;

        // 每 ~1 秒把各路峰值写进日志（哪路有信号、有没有真的出声）
        if (engine.isPlaying() && logTick % 10 == 0)
        {
            juce::String s ("play t=" + juce::String (engine.getSeconds(), 2) + "  peaks(db)=");
            for (int b = 0; b < juce::jmin (16, engine.getNumOutputBuses()); ++b)
                s << juce::String (juce::Decibels::gainToDecibels (engine.getBusPeak (b), -60.0f), 0) << " ";
            dbg (s);

            // 原始 32 通道：只列有信号的（验证 SV 到底往哪几路写）
            juce::String ch;
            for (int i = 0; i < 32; ++i)
            {
                const float db = juce::Decibels::gainToDecibels (engine.getChannelPeak (i), -60.0f);
                if (db > -59.0f)
                    ch << "ch" << i << "=" << juce::String (db, 0) << " ";
            }
            dbg ("  channels: " + (ch.isEmpty() ? juce::String ("(all silent)") : ch)
                 + "  monitorBus=" + juce::String (engine.getMonitorBus()));
        }

        const auto s = engine.getSeconds();
        const int total = (int) s;
        timeLabel.setText (juce::String (total / 60).paddedLeft ('0', 2) + ":"
                             + juce::String (total % 60).paddedLeft ('0', 2)
                             + "   |   " + juce::String (engine.getNumOutputBuses()) + U8(u8" 路输出")
                             + (engine.getSampleRate() > 0 ? ("   |   " + juce::String (engine.getSampleRate() / 1000.0, 1) + " kHz") : juce::String()),
                           juce::dontSendNotification);
    }

    //------------------------------------------------------------------
    void startScan (bool force)
    {
        chooser.setBusy (true);

        juce::StringArray dirs = scanDirsFromCommandLine (juce::JUCEApplication::getInstance()
                                                             ->getCommandLineParameterArray());
        if (dirs.isEmpty()) dirs = scanDirsFromConfig();
        if (dirs.isEmpty()) dirs = defaultDirs();

        std::vector<PluginEntry> cached;
        juce::StringArray cachedDirs;

        if (! force && loadCache (cachedDirs, cached) && cachedDirs == dirs && ! cached.empty())
        {
            chooser.setLog (U8(u8"使用缓存（") + juce::String ((int) cached.size()) + U8(u8" 个候选）\n")
                            + U8(u8"目录：") + dirs.joinIntoString ("; ") + "\n"
                            + U8(u8"要重新扫描点「重新扫描」。"));
            chooser.setEntries (std::move (cached));
            chooser.setStatus (U8(u8"就绪（缓存）。选一个版本，点「载入」。"));
            chooser.setBusy (false);
            maybeAutoLoad();
            return;
        }

        chooser.setStatus (U8(u8"正在扫描…"));

        // 扫描本身很快（只列文件名），放到后台线程避免卡界面
        juce::String dirsParam = dirs.joinIntoString ("\n");
        juce::Component::SafePointer<MainComponent> safe (this);

        juce::Thread::launch ([safe, dirsParam, dirs]()
        {
            juce::StringArray d;
            d.addTokens (dirsParam, "\n", "");

            juce::String report;
            auto found = scanDirs (d, report);
            dbg ("scan found=" + juce::String ((int) found.size()));
            saveCache (d, found);

            juce::MessageManager::callAsync ([safe, found, report]() mutable
            {
                if (safe == nullptr) return;
                safe->chooser.setLog (report);
                safe->chooser.setEntries (std::move (found));
                safe->chooser.setStatus (found.empty() ? U8(u8"没找到候选。") : U8(u8"就绪。选一个版本，点「载入」。"));
                safe->chooser.setBusy (false);
                safe->maybeAutoLoad();
            });
        });
    }

    //------------------------------------------------------------------
    void loadTrackFxFromArg()
    {
        const int eq = trackVstArg.indexOfChar ('=');
        if (eq <= 0) return;
        const int tr = trackVstArg.substring (0, eq).trim().getIntValue();
        const juce::File f (trackVstArg.substring (eq + 1).trim());
        if (! f.existsAsFile()) { dbg ("track-vst: file not found " + f.getFullPathName()); return; }
        juce::OwnedArray<juce::PluginDescription> types;
        for (auto* fmt : formatManager.getFormats())
            if (fmt->fileMightContainThisPluginType (f.getFullPathName())) fmt->findAllTypesForFile (types, f.getFullPathName());
        if (types.isEmpty()) { dbg ("track-vst: no types"); return; }
        juce::PluginDescription desc = *types[0];
        juce::Component::SafePointer<MainComponent> safe (this);
        formatManager.createPluginInstanceAsync (desc, 48000.0, 512, [safe, tr] (std::unique_ptr<juce::AudioPluginInstance> created, const juce::String& err)
        {
            if (safe == nullptr) return;
            if (created == nullptr) { dbg ("track-vst create failed: " + err); return; }
            created->setRateAndBufferSizeDetails (48000.0, 512);
            created->prepareToPlay (48000.0, 512);
            dbg ("track-vst loaded: track=" + juce::String (tr) + " name=" + created->getName() + " params=" + juce::String (created->getParameters().size()));
            for (auto* pp : created->getParameters()) dbg ("  fxparam " + juce::String (pp->getName (64)) + " = " + juce::String (pp->getValue (), 3) + "  [" + pp->getCurrentValueAsText() + "]");
            if (safe->fxSetArg.isNotEmpty())
            {
                juce::StringArray sets; sets.addTokens (safe->fxSetArg, ";", "");
                for (auto& kv : sets)
                {
                    const int e2 = kv.indexOfChar ('=');
                    if (e2 <= 0) continue;
                    const juce::String nm = kv.substring (0, e2).trim();
                    const float val = (float) kv.substring (e2 + 1).trim().getDoubleValue();
                    for (auto* pp : created->getParameters())
                        if (juce::String (pp->getName (64)).trim() == nm) { pp->setValue (val); dbg ("fx-set " + nm + " = " + juce::String (val) + " -> " + pp->getCurrentValueAsText()); }
                }
            }
            safe->trackFxOwners[tr].push_back (std::move (created));
            safe->engine.addTrackFx (tr, safe->trackFxOwners[tr].back().get());
            dbg ("track-vst active: track=" + juce::String (tr));
        });
    }

    void loadPlugin (const PluginEntry& e)
    {
        dbg ("load start: " + e.file.getFullPathName());
        chooser.setBusy (true);
        chooser.setStatus (U8(u8"载入中…（首次要枚举类型，可能十几秒）"));

        juce::OwnedArray<juce::PluginDescription> types;
        for (auto* f : formatManager.getFormats())
            if (f->fileMightContainThisPluginType (e.file.getFullPathName()))
                f->findAllTypesForFile (types, e.file.getFullPathName());

        if (types.isEmpty())
        {
            chooser.setStatus (U8(u8"这个文件里没找到插件类型：") + e.file.getFileName());
            chooser.setBusy (false);
            return;
        }

        // SV 的 ARA 版与普通版同名文件里可能有多个类型：优先选名字不带 ARA 的
        juce::PluginDescription desc = *types[0];
        for (auto* t : types)
            if (! t->name.containsIgnoreCase ("ara")) { desc = *t; break; }

        juce::Component::SafePointer<MainComponent> safe (this);
        PluginEntry entryCopy = e;

        formatManager.createPluginInstanceAsync (desc, 44100.0, 512,
            [safe, entryCopy] (std::unique_ptr<juce::AudioPluginInstance> created, const juce::String& error)
            {
                if (safe == nullptr) return;

                dbg ("created=" + juce::String (created != nullptr ? "yes" : "no") + " err=" + error);
                if (created == nullptr)
                {
                    safe->chooser.setStatus (U8(u8"载入失败：") + error);
                    safe->chooser.setBusy (false);
                    return;
                }

                if (safe->instance != nullptr) safe->instance.reset();
                safe->instance = std::move (created);

                safe->instance->setRateAndBufferSizeDetails (44100.0, 512);
                safe->instance->prepareToPlay (44100.0, 512);

                safe->chooser.setVisible (false);
                safe->host.setVisible (true);
                safe->host.setDetachedMode (safe->detachedEditor);
                safe->host.setPlugin (safe->instance.get(), entryCopy);

                // ---- 里程碑 2：开全部输出总线 + 起音频设备 + 显示播放条/电平表 ----
                safe->engine.setMonoBuses (safe->monoBusesArg);
                safe->engine.playheadLogging.store (safe->playheadTraceArg);
                // ⚠️ 2026-11-15 修的 bug：以前从来没把 transport 交给插件 ——
                //    AudioPlayHead 只是自己实现了，却没有 setPlayHead(实例) ⇒
                //    SV 收不到「宿主正在播放」，一直是停止态，processBlock 全程静音。
                safe->instance->setPlayHead (&safe->engine);
                if (safe->instrumentInstance != nullptr)
                    safe->instrumentInstance->setPlayHead (&safe->engine);
                dbg ("playhead attached: " + juce::String (safe->instance->getPlayHead() != nullptr ? "yes" : "no"));

                // --restore-early：先灌状态、再协商总线（SV 可能在这时建路由表）
                if (! safe->noRestore && safe->restoreEarly)
                {
                    safe->restoreStateIfAny();
                    dbg ("state restored EARLY (before bus layout)");
                }

                const bool layoutOk = SvAudioEngine::applyBusLayout (*safe->instance, safe->engine.monoBuses);
                safe->instance->setRateAndBufferSizeDetails (44100.0, 512);
                safe->instance->prepareToPlay (44100.0, 512);
                dbg ("bus layout: ok=" + juce::String ((int) layoutOk)
                     + " mono=" + juce::String ((int) safe->engine.monoBuses)                     + " buses=" + juce::String (safe->instance->getBusCount (false))
                     + " totalOut=" + juce::String (safe->instance->getTotalNumOutputChannels()));
                for (int bi = 0; bi < juce::jmin (20, safe->instance->getBusCount (false)); ++bi)
                    if (auto* bus = safe->instance->getBus (false, bi))
                        dbg ("  outbus[" + juce::String (bi) + "] name='" + bus->getName()
                             + "' layout=" + bus->getCurrentLayout().getDescription()
                             + " enabled=" + juce::String ((int) bus->isEnabled()));

                if (safe->relayoutAfterMs > 0)
                {
                    juce::Timer::callAfterDelay (safe->relayoutAfterMs, [safe]
                    {
                        if (safe->instance != nullptr)
                        {
                            // 先缩到 1 路（强制 JUCE 真正调用 VST3 的 setBusArrangements）
                            juce::AudioProcessor::BusesLayout l1;
                            l1.outputBuses.add (juce::AudioChannelSet::stereo());
                            safe->instance->setBusesLayout (l1);
                            dbg ("relayout phase1: 1 bus");

                            juce::Timer::callAfterDelay (500, [safe]
                            {
                                if (safe->instance != nullptr)
                                {
                                    SvAudioEngine::applyBusLayout (*safe->instance, safe->engine.monoBuses);
                                    dbg ("relayout phase2: 16 buses");
                                }
                            });
                        }
                    });
                }

                safe->engine.attach (safe->instance.get());
                safe->engine.setMonitorBus (safe->monitorBusArg);
                if (safe->masterGainArg != 0.0f) { safe->engine.setMasterGainDb (safe->masterGainArg); dbg ("--master-gain: " + juce::String (safe->masterGainArg) + " dB"); }
                if (safe->trackEqArg.isNotEmpty())
                {
                    juce::StringArray a; a.addTokens (safe->trackEqArg, ":", "");
                    if (a.size() >= 4) { safe->engine.setTrackEq (a[0].getIntValue(), a[1].getFloatValue(), a[2].getFloatValue(), a[3].getFloatValue()); dbg ("--track-eq: " + safe->trackEqArg); }
                }
                if (safe->trackCompArg.isNotEmpty())
                {
                    juce::StringArray a; a.addTokens (safe->trackCompArg, ":", "");
                    if (a.size() >= 3) { safe->engine.setTrackComp (a[0].getIntValue(), a[1].getFloatValue(), a[2].getFloatValue()); dbg ("--track-comp: " + safe->trackCompArg); }
                }
                if (safe->trackGainArg.isNotEmpty())
                {
                    juce::StringArray parts; parts.addTokens (safe->trackGainArg, ",", "");
                    for (auto& part : parts)
                    {
                        const int eq = part.indexOfChar ('=');
                        if (eq > 0)
                        {
                            const int ti = part.substring (0, eq).trim().getIntValue();
                            const float db = part.substring (eq + 1).trim().getFloatValue();
                            safe->engine.setTrackGainDb (ti, db);
                            dbg ("--track-gain: track " + juce::String (ti) + " = " + juce::String (db) + " dB");
                        }
                    }
                }
                // 默认路径：总线协商完之后再灌状态（--restore-early / --restore-late 会换时点）
                if (! safe->noRestore && ! safe->restoreEarly && ! safe->restoreLate)
                    safe->restoreStateIfAny();  // 上次退出时存的工程状态（含 UI 布局，坏了就用 --no-restore）

                safe->unhideBtn.setVisible (g_forceUnhide != nullptr);
                safe->unhideBtn.toFront (false);
                safe->playBtn.setButtonText (U8(u8"▶ 播放"));
                // [AKDAGENT 2026-12-17] 用户：上下栏全删 → 只留纯净的 SV 页面（下栏按钮/时间/电平表/提醒条都不显示）
                safe->playBtn.setVisible (false);
                safe->svpBtn.setVisible (false);
                safe->connBtn.setVisible (false);
                safe->rewindBtn.setVisible (false);
                safe->timeLabel.setVisible (false);
                safe->meters.setVisible (false);
                safe->splitHint.setVisible (false);
                safe->mixerBtn.setVisible (true);
                safe->saveBtn.setVisible (true);
                safe->loadBtn.setVisible (true);
                safe->plugBtn.setVisible (true);
                safe->hostPlayBtn.setVisible (true);
                safe->exportAudioBtn.setVisible (true);
                // 提醒挪到窗口标题栏（不再占一条 UI）
                if (auto* dw = safe->findParentComponentOfClass<juce::DocumentWindow>())
                    dw->setName (U8(u8"音频模式  ·  ⚠ SV 设置 →「音频」→ 通道布局 选「各音轨」（不是「各音轨 - 合并」）"));

                safe->deviceManager.initialiseWithDefaultDevices (0, 2);
                safe->deviceManager.addAudioCallback (&safe->engine);
                if (safe->trackVstArg.isNotEmpty()) safe->loadTrackFxFromArg();
                safe->resetMixerForNewProject();
                safe->loadMixerInserts();

                // --restore-late：设备/16 路总线都活了以后再灌一次状态
                //   （SV 可能按"当时的总线数"决定合并还是分轨；它只在 prepareToPlay 前后算一次）
                if (! safe->noRestore && safe->restoreLate)
                {
                    safe->restoreStateIfAny();
                    dbg ("state restored LATE (device running)");
                }

                if (safe->dumpParams)
                    for (auto* prm : safe->instance->getParameters())
                        if (prm != nullptr)
                            dbg ("param: " + prm->getName (64) + "  range=" + juce::String (prm->getNumSteps()));
                dbg ("COM apartment after plugin load: " + describeComApartment());
                dbg ("after layout: buses=" + juce::String (safe->instance->getBusCount (false))
                     + " totalOut=" + juce::String (safe->instance->getTotalNumOutputChannels()));

                safe->host.resized();
                safe->resized();

                // --quit-after <ms>：无人值守测试（到点存状态 + 退出）
                if (safe->quitAfterMs > 0)
                {
                    const int ms = safe->quitAfterMs;
                    juce::Timer::callAfterDelay (ms, [safe]
                    {
                        if (safe != nullptr)
                        {
                            // 先停播：setPlaying(false) 会把已录内容写成 svdaw-capture.wav
                            safe->engine.setPlaying (false);
                            safe->saveStateNow();
                        }
                        dbg ("quit-after: state saved, capture flushed, quitting");
                        if (auto* app = juce::JUCEApplication::getInstance())
                            app->systemRequestedQuit();
                    });
                    dbg ("quit-after armed: " + juce::String (ms) + " ms");
                }

                dbg ("editor preferred = " + juce::String (safe->host.editorPreferredSize().x) + "x"
                                        + juce::String (safe->host.editorPreferredSize().y));
                if (auto es = safe->host.editorPreferredSize(); es.x > 200 && es.y > 150)
                {
                    if (auto* d = juce::Desktop::getInstance().getDisplays().getPrimaryDisplay())
                    {
                        // ⚠️ JUCE 的 userArea 已经是**逻辑像素**（本机 2560×1440 @150% → 1707×920），
                        //    别再除以 scale，否则窗口会被缩到 2/3（2026-11-14 实测踩过）
                        const int maxW = juce::jmax (800, (int) d->userArea.getWidth()  - 20);
                        const int maxH = juce::jmax (520, (int) d->userArea.getHeight() - 20);

                        const int w = juce::jmin (es.x, maxW);
                        const int h = juce::jmin (es.y + 24, maxH);   // [AKDAGENT 2026-12-17] 上下栏删了：只要编辑器 + 标题栏

                        auto* win = safe->findParentComponentOfClass<juce::DocumentWindow>();
                        dbg ("resize: es=" + juce::String (es.x) + "x" + juce::String (es.y)
                             + " scale=" + juce::String (d->scale)
                             + " area=" + d->userArea.toString()
                             + " max=" + juce::String (maxW) + "x" + juce::String (maxH)
                             + " -> " + juce::String (w) + "x" + juce::String (h)
                             + " win=" + juce::String (win != nullptr ? "yes" : "no"));
                        if (win != nullptr)
                            win->setSize (w, h);
                    }
                }

                // ---- 乐器槽：拿 --instrument 关键词再建一个插件实例 ----
                if (safe->instrumentNeedle.isNotEmpty())
                {
                    for (auto* f : safe->formatManager.getFormats())
                    {
                        juce::OwnedArray<juce::PluginDescription> instTypes;
                        for (auto& e2 : safe->chooser.getEntries())
                        {
                            if (! e2.file.getFullPathName().containsIgnoreCase (safe->instrumentNeedle)
                                && ! e2.label.containsIgnoreCase (safe->instrumentNeedle))
                                continue;

                            if (f->fileMightContainThisPluginType (e2.file.getFullPathName()))
                                f->findAllTypesForFile (instTypes, e2.file.getFullPathName());

                            if (instTypes.isEmpty()) break;

                            juce::String err;
                            auto inst = safe->formatManager.createPluginInstance (*instTypes[0],
                                                                                  safe->engine.getSampleRate() > 0 ? safe->engine.getSampleRate() : 48000.0,
                                                                                  512, err);
                            if (inst != nullptr)
                            {
                                inst->setRateAndBufferSizeDetails (safe->engine.getSampleRate(), 512);
                                inst->prepareToPlay (safe->engine.getSampleRate(), 512);
                                safe->instrumentInstance = std::move (inst);
                                safe->engine.instrument = safe->instrumentInstance.get();
                                safe->engine.instrumentMidiOn.store (safe->instrumentMidiArg);
                                dbg ("instrument loaded: " + e2.label + " midi=" + juce::String ((int) safe->instrumentMidiArg));
                            }
                            else
                            {
                                dbg ("instrument create failed: " + err);
                            }
                            break;
                        }
                        if (safe->instrumentInstance != nullptr) break;
                    }
                }
                if (safe->mixProjectArg.isNotEmpty())
            {
                MainComponent* mraw = safe.getComponent();
                auto mf = juce::File (safe->mixProjectArg);
                auto mt = juce::JSON::parse (mf.loadFileAsString());
                auto mx = mt.getProperty ("scriptData", {}).getProperty ("mixer", {});
                auto trs = mx.getProperty ("tracks", {});
                int mr = 0;
                if (mraw != nullptr) if (auto* arr = trs.getArray())
                {
                    for (auto& tv : *arr)
                    {
                        const int ti = (int) tv.getProperty ("i", -1);
                        if (ti < 0 || ti >= 32) continue;
                        auto mv = tv.getProperty ("mixer", {});
                        if (mv.isObject())
                        {
                            mraw->engine.setTrackGainDb (ti, (float) (double) mv.getProperty ("gainDecibel", 0.0));
                            mraw->engine.setTrackMute (ti, (bool) mv.getProperty ("mute", false));
                            mraw->engine.setTrackSolo (ti, (bool) mv.getProperty ("solo", false));
                            mraw->engine.setTrackPan (ti, (float) (double) mv.getProperty ("pan", 0.0));
                            mr++;
                        }
                        auto scs = tv.getProperty ("sidechains", {});
                        if (auto* sa = scs.getArray())
                            for (auto& sv : *sa)
                            {
                                const juce::String sn = sv.toString().trim(); if (sn.isEmpty()) continue;
                                int sIdx = -1; int k2 = 0;
                                for (auto& t2 : *arr) { if (t2.getProperty ("name", "").toString() == sn) { sIdx = (int) t2.getProperty ("i", -1); break; } }
                                if (sIdx >= 0) { mraw->engine.setSidechainSource (ti, sIdx); dbg ("mix sidechain: track " + juce::String (ti) + " <- " + sn); }
                            }
                        auto rts = tv.getProperty ("routes", {});
                        if (auto* ra = rts.getArray())
                            for (auto& rv : *ra)
                            {
                                const juce::String rs = rv.toString().trim();
                                if (rs.startsWithIgnoreCase ("Bus "))
                                {
                                    const int bn = rs.substring (4).trim().getIntValue();
                                    if (bn >= 1 && bn <= 16) { mraw->engine.setBusToTrack (bn - 1, ti); dbg ("mix route: bus " + juce::String (bn) + " -> track " + juce::String (ti)); }
                                }
                            }
                        auto vs = tv.getProperty ("vst", {});
                        if (auto* va = vs.getArray())
                        {
                            int vIdx = 0;
                            for (auto& vv : *va)
                            {
                                const juce::String vn = vv.getProperty ("name", "").toString().trim();
                                if (vn.isEmpty()) continue;
                                auto vfiles = juce::File ("C:\\Program Files\\Common Files\\VST3").findChildFiles (juce::File::findFiles, false, "*.vst3");
                                for (auto& vf : vfiles)
                                {
                                    const juce::String fn = vf.getFileNameWithoutExtension();
                                    if (! fn.containsIgnoreCase (vn) && ! vn.containsIgnoreCase (fn)) continue;
                                    juce::OwnedArray<juce::PluginDescription> vtypes;
                                    for (auto* fmt : safe->formatManager.getFormats())
                                        if (fmt->fileMightContainThisPluginType (vf.getFullPathName())) fmt->findAllTypesForFile (vtypes, vf.getFullPathName());
                                    if (vtypes.isEmpty()) continue;
                                    auto vdesc = *vtypes[0];
                                    juce::Component::SafePointer<MainComponent> vsafe (mraw);
                                    safe->formatManager.createPluginInstanceAsync (vdesc, 48000.0, 512, [vsafe, ti, vn, vIdx] (std::unique_ptr<juce::AudioPluginInstance> created, const juce::String& verr)
                                    {
                                        if (vsafe == nullptr) return;
                                        if (created == nullptr) { dbg ("mix-vst create failed: " + vn + " " + verr); return; }
                                        dbg ("mix-vst buses: in=" + juce::String (created->getBusCount (true)) + " out=" + juce::String (created->getBusCount (false)));
                                        for (int ib = 0; ib < created->getBusCount (true); ++ib) if (auto* bb = created->getBus (true, ib)) dbg ("  mix-vst inbus " + juce::String (ib) + " " + bb->getName() + " ch=" + juce::String (bb->getNumberOfChannels()) + " on=" + juce::String ((int) bb->isEnabled()));
                                        created->setRateAndBufferSizeDetails (48000.0, 512);
                                        created->prepareToPlay (48000.0, 512);
                                        vsafe->trackFxOwners[ti].push_back (std::move (created));
                                        vsafe->engine.setTrackFxAt (ti, vIdx, vsafe->trackFxOwners[ti].back().get());
                                        dbg ("mix-vst loaded: track=" + juce::String (ti) + " " + vn);
                                    });
                                    break;
                                }
                                ++vIdx;
                            }
                        }
                    }
                }
                dbg ("mix project loaded: " + mf.getFullPathName() + " tracks=" + juce::String (mr));
            }
            if (safe->mixDumpArg)
            {
                if (auto* drew = safe.getComponent())
                {
                    for (int ti = 0; ti < 8; ++ti)
                        dbg ("mix state track " + juce::String (ti) + " gain=" + juce::String (drew->engine.getTrackGainDb (ti), 2) + "dB pan=" + juce::String (drew->engine.getTrackPan (ti), 2) + " mute=" + juce::String ((int) drew->engine.getTrackMute (ti)) + " solo=" + juce::String ((int) drew->engine.getTrackSolo (ti)));
                }
            }
            if (safe->offlineTo > safe->offlineFrom)
            {
                MainComponent* rw = safe.getComponent();
                const double of = safe->offlineFrom, ot = safe->offlineTo; const int ob = safe->offlineBus;
                dbg ("offline render armed after " + juce::String (safe->offlineDelayMs) + " ms: " + juce::String (of, 2) + "-" + juce::String (ot, 2) + "s bus=" + juce::String (ob));
                juce::Timer::callAfterDelay (safe->offlineDelayMs, [rw, of, ot, ob] () {
                    if (rw == nullptr) return;
                    const bool ok = rw->engine.renderOfflineRange (of, ot, ob);
                    dbg ("offline render " + juce::String (ok ? "ok" : "fail"));
                    if (auto* app = juce::JUCEApplication::getInstance()) app->systemRequestedQuit();
                });
            }
            if (safe->autoPlay)
                {
                    // --play-delay <ms>：等 SV 把工程渲染完再起播
                    //   实测：载入工程后 SV2 先把 13 轨合成一遍（钢琴卷帘里波形出现即完成），
                    //   期间它是「停止」态；立刻起播会让 SV 一直不出声。
                    MainComponent* raw = safe.getComponent();
                    // --silent-capture：录制期间不出声（录音内容不受影响）
                    if (raw != nullptr && safe->silentCaptureArg)
                        raw->engine.setMuteOutputWhileCapturing (true);
                    const double playFrom = safe->playFromSec;
                                            auto startPlay = [raw, playFrom]()
                    {
                        if (raw == nullptr) return;
            if (playFrom > 0) raw->engine.setSamplePosSeconds (playFrom);
                        raw->engine.setPlaying (true);
                        raw->playBtn.setButtonText (U8(u8"⏸ 暂停"));
                        dbg ("play started");
                    };
                    if (safe->playDelayMs > 0)
                    {
                        juce::Timer::callAfterDelay (safe->playDelayMs, startPlay);
                        dbg ("play delayed: " + juce::String (safe->playDelayMs) + " ms");
                    }
                    else
                        startPlay();

                    // --play-restart <ms>：SV 还没渲染完就起播的话，那一段永远是静音；
                    //   渲染完了把 transport 回零重来一次（实测：这样才有声）
                    if (safe->playRestartMs > 0)
                    {
                        const int ms = safe->playRestartMs;
                        juce::Timer::callAfterDelay (ms, [raw, ms, playFrom]
                        {
                            if (raw == nullptr) return;
                            raw->engine.setPlaying (false);
            if (playFrom > 0) raw->engine.setSamplePosSeconds (playFrom);
                            raw->engine.setPlaying (true);
                            raw->playBtn.setButtonText (U8(u8"⏸ 暂停"));
                            dbg ("play restarted at t=0 (" + juce::String (ms) + " ms)");
                        });
                        dbg ("play-restart armed: " + juce::String (ms) + " ms");
                    }
                }

                safe->chooser.setStatus (U8(u8"已载入：") + entryCopy.label);
            if (auto* tw = safe->findParentComponentOfClass<juce::DocumentWindow>()) tw->setName (entryCopy.label);   // 窗口名改成 VST 同名
                saveLastPluginPath (entryCopy.file.getFullPathName());
            });
    }

    //------------------------------------------------------------------
    // 读 .svp（不需要桥）
    void openSvpChooser()
    {
        svpChooser = std::make_unique<juce::FileChooser> (
            U8(u8"选择 .svp 工程"),
            juce::File::getSpecialLocation (juce::File::userDocumentsDirectory), "*.svp");

        svpChooser->launchAsync (juce::FileBrowserComponent::openMode
                                  | juce::FileBrowserComponent::canSelectFiles,
            [this] (const juce::FileChooser& fc)
            {
                auto file = fc.getResult();
                if (file == juce::File()) return;

                const bool ok = svp::load (file, svpProject);
                svpPanel.setProject (svpProject, ok);
                svpPanel.setVisible (true);
                resized();

                dbg ("svp ok=" + juce::String ((int) ok)
                     + " tracks=" + juce::String ((int) svpProject.tracks.size())
                     + " notes=" + juce::String (svpProject.totalNotes())
                     + (ok ? juce::String() : (" err=" + svpProject.error)));
            });
    }
    //------------------------------------------------------------------
    // 工程状态（插件 state 块）—— 退出时存，启动时还原
    //   ⚠️ 就是 SV 的 getStateInformation 字节（约 1.8 MB / 13 轨），不是 .svp
    //------------------------------------------------------------------
    // [2026-12-22] 保存/加载「工程」= SV 插件的状态块（跟 svdaw-last-state.bin 同格式）
    // [2026-12-23] 导出工程 = 从状态块里的完整工程 JSON 生成 .svp（带 scriptData.mixer）
    void saveStateToUserFile (const juce::File& f)
    {
        if (instance == nullptr) return;
        juce::MemoryBlock mb;
        instance->getStateInformation (mb);
        auto outer = juce::JSON::parse (svStateOuterText (mb));
        auto* oo = outer.getDynamicObject(); if (oo == nullptr) { dbg ("svp export: bad state"); return; }
        auto inner = juce::JSON::parse (oo->getProperty ("projectContent").toString());
        auto* io = inner.getDynamicObject(); if (io == nullptr) { dbg ("svp export: no projectContent"); return; }
        juce::DynamicObject* sd = io->getProperty ("scriptData").getDynamicObject();
        if (sd == nullptr) { sd = new juce::DynamicObject(); io->setProperty ("scriptData", juce::var (sd)); }
        sd->setProperty ("mixer", juce::JSON::parse (mixerInsertsFile().loadFileAsString()));
        const juce::String txt = juce::JSON::toString (inner, false);
        if (f.replaceWithText (txt))
            dbg ("svp exported: " + juce::String (txt.length()) + " chars -> " + f.getFullPathName());
        else dbg ("svp export FAILED: " + f.getFullPathName());
    }

    // 导入 .svp → 塞进当前状态块（projectContent）→ setStateInformation
    void loadStateFromUserFile (const juce::File& f)
    {
        if (instance == nullptr || ! f.existsAsFile()) return;
        juce::String txt = f.loadFileAsString();
        while (txt.endsWithChar ('\0') || txt.endsWithChar (' ') || txt.endsWithChar ('\n') || txt.endsWithChar ('\r')) txt = txt.dropLastCharacters (1);
        auto inner = juce::JSON::parse (txt);
        auto* io = inner.getDynamicObject(); if (io == nullptr) { dbg ("svp import: bad json " + f.getFullPathName()); return; }
        juce::MemoryBlock mb;
        instance->getStateInformation (mb);
        auto outer = juce::JSON::parse (svStateOuterText (mb));
        auto* oo = outer.getDynamicObject(); if (oo == nullptr) { dbg ("svp import: bad state"); return; }
        oo->setProperty ("projectContent", txt);
        auto nbm = svStateRebuildWithOuterText (mb, juce::JSON::toString (outer, false));
        if (nbm.getSize() == 0) { dbg ("svp import: rebuild failed"); return; }
        instance->setStateInformation (nbm.getData(), (int) nbm.getSize());
        refreshVmAutosFromState();
        juce::var mix;
        if (auto* so = io->getProperty ("scriptData").getDynamicObject()) mix = so->getProperty ("mixer");
        if (mix.isObject())
        {
            mixerInsertsFile().replaceWithText (juce::JSON::toString (mix, false));
            dbg ("svp import: mixer <- scriptData.mixer");
            reloadMixerInserts();
        }
        dbg ("svp imported: " + juce::String ((int) nbm.getSize()) + " bytes <- " + f.getFullPathName());
    }
    // [2026-12-23] 导出音频：用现有 capture 通道（主混音，含 track FX）录完整工程 → 写 wav
    double svProjectSeconds()
    {
        if (instance == nullptr) return 30.0;
        juce::MemoryBlock mb; instance->getStateInformation (mb);
        auto pr = svStateProjectJson (mb); auto* po = pr.getDynamicObject(); if (po == nullptr) return 30.0;
        double bpm = 120.0;
        if (auto* ta = po->getProperty ("time").getProperty ("tempo", {}).getArray())
            if (ta->size() > 0) { auto v = (double) ta->getReference (0).getProperty ("bpm", 120.0); if (v > 0) bpm = v; }
        double maxB = 0;
        auto addNotes = [&maxB] (const juce::var& g)
        {
            auto* ga = g.getProperty ("notes", {}).getArray(); if (ga == nullptr) return;
            for (auto& n : *ga) { double e = (double) n.getProperty ("onset", 0) + (double) n.getProperty ("duration", 0); if (e > maxB) maxB = e; }
        };
        if (auto* lib = po->getProperty ("library").getArray()) for (auto& lv : *lib) addNotes (lv);
        if (auto* trs = po->getProperty ("tracks").getArray()) for (auto& tv : *trs) if (auto* to = tv.getDynamicObject()) addNotes (to->getProperty ("mainGroup"));
        return maxB > 0 ? maxB * 60.0 / bpm + 2.0 : 30.0;
    }
    void startAudioExport (const juce::File& outFile)
    {
        if (instance == nullptr) return;
        double secs = svProjectSeconds();
        engine.captureOutFile = outFile.withFileExtension ("wav");
        engine.captureSecs = juce::jlimit (1, 1800, (int) std::ceil (secs) + 2);
        engine.setSamplePosSeconds (0.0);
        exportStopFrames = (juce::int64) (secs * 48000.0);
        engine.setPlaying (true);
        hostPlayBtn.setButtonText (U8(u8"⏸ 暂停"));
        playBtn.setButtonText (U8(u8"⏸ 暂停"));
        dbg ("audio export started: " + engine.captureOutFile.getFullPathName() + " secs=" + juce::String (secs, 1));
    }
    void exportAudioChooserOpen()
    {
        if (instance == nullptr) return;
        exportAudioChooser = std::make_unique<juce::FileChooser> (
            U8(u8"导出音频"), juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile (currentSvProjectName() + ".wav"), "*.wav");
        exportAudioChooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::warnAboutOverwriting,
            [this] (const juce::FileChooser& fc)
            {
                auto file = fc.getResult();
                if (file == juce::File()) return;
                startAudioExport (file);
            });
    }

    // [2026-12-23] 默认导出文件名 = SV 当前工程名（projectPath 的文件名；没有则 renderConfig.filename）
    juce::String currentSvProjectName()
    {
        if (instance == nullptr) return "未命名";
        juce::MemoryBlock mb; instance->getStateInformation (mb);
        auto outer = juce::JSON::parse (svStateOuterText (mb));
        auto* oo = outer.getDynamicObject(); if (oo == nullptr) return "未命名";
        const juce::String pp = oo->getProperty ("projectPath").toString();
        if (pp.isNotEmpty()) return juce::File (pp).getFileNameWithoutExtension();
        auto inner = juce::JSON::parse (oo->getProperty ("projectContent").toString());
        if (auto* io = inner.getDynamicObject())
        {
            auto fn = io->getProperty ("renderConfig").getProperty ("filename", "").toString();
            if (fn.isNotEmpty()) return fn;
        }
        return "未命名";
    }
    void saveProjectChooser()
    {
        if (instance == nullptr) return;
        saveProjChooser = std::make_unique<juce::FileChooser> (
            U8(u8"保存工程"), juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile (currentSvProjectName() + ".svp"), "*.svp");
        saveProjChooser->launchAsync (juce::FileBrowserComponent::saveMode
                                      | juce::FileBrowserComponent::canSelectFiles
                                      | juce::FileBrowserComponent::warnAboutOverwriting,
            [this] (const juce::FileChooser& fc)
            {
                auto file = fc.getResult();
                if (file == juce::File()) return;
                if (! file.hasFileExtension ("svp")) file = file.withFileExtension ("svp");
                saveStateToUserFile (file);
            });
    }
    void loadProjectChooser()
    {
        if (instance == nullptr) return;
        loadProjChooser = std::make_unique<juce::FileChooser> (
            U8(u8"加载工程"), juce::File::getSpecialLocation (juce::File::userDocumentsDirectory), "*.svp");
        loadProjChooser->launchAsync (juce::FileBrowserComponent::openMode
                                      | juce::FileBrowserComponent::canSelectFiles,
            [this] (const juce::FileChooser& fc)
            {
                auto file = fc.getResult();
                if (file == juce::File()) return;
                loadStateFromUserFile (file);
            });
    }
    void openMixerConsole()
    {
        auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
        auto docs = exeDir.getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory();

        juce::StreamingSocket sock;
        const bool up = sock.connect ("127.0.0.1", 34569, 300);
        sock.close();
        if (! up)
        {
            auto script = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer.cjs");
            if (! script.existsAsFile()) script = akdAutomixDir().getChildFile ("mixer.cjs");
            dbg ("mixer: server not up -> starting " + script.getFullPathName());
            juce::ChildProcess cp;
            if (script.existsAsFile())
                cp.start ("cmd.exe /c start \"\" /min node \"" + script.getFullPathName() + "\"");
            for (int i = 0; i < 50; ++i)
            {
                juce::Thread::sleep (100);
                juce::StreamingSocket s2;
                if (s2.connect ("127.0.0.1", 34569, 200)) { s2.close(); break; }
            }
        }

        // [2026-12-22] 混音台 = Electron 窗口（不是浏览器网页）
        auto electronExe = docs.getChildFile ("SVAgent").getChildFile ("electron").getChildFile ("node_modules").getChildFile ("electron").getChildFile ("dist").getChildFile ("electron.exe");
        auto appDir = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer-electron");
        dbg ("mixer: electron window " + electronExe.getFullPathName() + " app=" + appDir.getFullPathName());
        juce::ChildProcess cp;
        cp.start ("\"" + electronExe.getFullPathName() + "\" \"" + appDir.getFullPathName() + "\"");
    }
    //------------------------------------------------------------------
    // [2026-12-22] 混音台插入槽的 VST（tools/automix/mixer-inserts.json）→ 真的加载进 trackFx 链
    //               + 「插件」按钮：选一个插件 → 打开它的编辑器窗口
    juce::File mixerInsertsFile() const
    {
        auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
        auto docs = exeDir.getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory();
        auto f = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer-inserts.json");
        if (! f.existsAsFile()) f = akdAutomixDir().getChildFile ("mixer-inserts.json");
        return f;
    }
    // [2026-12-23] 每次打开 = 新工程 → 混音台也清空（插入槽）
    void resetMixerForNewProject()
    {
        auto mf = mixerInsertsFile();
        mf.replaceWithText ("{}");
        dbg ("mixer reset for new project: " + mf.getFullPathName());
    }

    void loadMixerInserts()
    {
        auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
        auto docs = exeDir.getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory();
        auto jf = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer-inserts.json");
        if (! jf.existsAsFile()) jf = akdAutomixDir().getChildFile ("mixer-inserts.json");
        if (! jf.existsAsFile()) { dbg ("mixer-inserts: not found"); return; }
        auto root = juce::JSON::parse (jf);
        auto* obj = root.getDynamicObject();
        if (obj == nullptr) { dbg ("mixer-inserts: bad json"); return; }
        { auto cf = mixerCmdFile(); if (cf.existsAsFile()) { auto cr = juce::JSON::parse (cf); if (auto* co = cr.getDynamicObject()) lastMixerCmdSeq = co->getProperty ("seq").toString().getLargeIntValue(); } }
        dbg ("mixer-inserts: loading from " + jf.getFullPathName());
        for (auto& kv : obj->getProperties())
        {
            const int tr = kv.name.toString().getIntValue();
            if (auto* ar = kv.value.getArray())
                for (auto& vv : *ar)
                {
                    const juce::String vn = vv.getProperty ("name", "").toString().trim();
                    if (vn.isEmpty()) continue;
                    loadInsertVst (tr, vn);
                }
        }
    }

    void loadInsertVst (int tr, const juce::String& vn)
    {
        juce::Array<juce::File> vfiles;
        juce::File vroot ("C:\\Program Files\\Common Files\\VST3");
        vroot.findChildFiles (vfiles, juce::File::findFiles, true, "*.vst3");
        for (auto& vf : vfiles)
        {
            const juce::String fn = vf.getFileNameWithoutExtension();
            if (! fn.containsIgnoreCase (vn) && ! vn.containsIgnoreCase (fn)) continue;
            juce::OwnedArray<juce::PluginDescription> vtypes;
            for (auto* fmt : formatManager.getFormats())
                if (fmt->fileMightContainThisPluginType (vf.getFullPathName())) fmt->findAllTypesForFile (vtypes, vf.getFullPathName());
            if (vtypes.isEmpty()) continue;
            auto vdesc = *vtypes[0];
            juce::Component::SafePointer<MainComponent> vsafe (this);
            formatManager.createPluginInstanceAsync (vdesc, 48000.0, 512, [vsafe, tr, vn] (std::unique_ptr<juce::AudioPluginInstance> created, const juce::String& err)
            {
                if (vsafe == nullptr) return;
                if (created == nullptr) { dbg ("insert-vst create failed: " + vn + " " + err); return; }
                created->setRateAndBufferSizeDetails (48000.0, 512);
                created->prepareToPlay (48000.0, 512);
                auto* raw = created.get();
                vsafe->trackFxOwners[tr].push_back (std::move (created));
                vsafe->engine.addTrackFx (tr, raw);
                vsafe->insertPlugins.push_back ({ tr, vn, raw });
                vsafe->watchParams (raw);
                vsafe->refreshVmAutosFromState();
                dbg ("insert-vst loaded: track=" + juce::String (tr) + " " + vn + " hasEditor=" + juce::String (raw->hasEditor() ? 1 : 0));
            });
            return;
        }
        dbg ("insert-vst: no matching .vst3 file for " + vn);
    }

    int lastMixerCmdSeq = 0;
    juce::File mixerCmdFile() const
    {
        auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
        auto docs = exeDir.getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory();
        auto f = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer-cmd.json");
        if (! f.existsAsFile()) f = akdAutomixDir().getChildFile ("mixer-cmd.json");
        return f;
    }
    void pollMixerCmd()
    {
        if (instance == nullptr) return;
        auto cf = mixerCmdFile();
        if (! cf.existsAsFile()) return;
        auto root = juce::JSON::parse (cf);
        auto* o = root.getDynamicObject(); if (o == nullptr) return;
        const int seq = o->getProperty ("seq").toString().getLargeIntValue();
        if (seq == lastMixerCmdSeq) return;
        lastMixerCmdSeq = seq;
        const juce::String op = o->getProperty ("op").toString();
        if (op == "reload") { dbg ("mixer-cmd: reload inserts"); reloadMixerInserts(); }
        else if (op == "openEditor")
        {
            const int t = o->getProperty ("t").toString().getIntValue();
            const int k = o->getProperty ("k").toString().getIntValue();
            dbg ("mixer-cmd: openEditor t=" + juce::String (t) + " k=" + juce::String (k));
            int n = 0;
            for (auto& ip : insertPlugins)
                if (ip.track == t) { if (n == k) { openPluginEditor (ip.inst); break; } ++n; }
        }
        // [2026-12-23] agent 自动控制：同一个 mixer-cmd.json 文件通道，agent 写 {seq,op,...} 即可
        else if (op == "play")  { engine.setPlaying (true);  playBtn.setButtonText (U8(u8"⏸ 暂停")); hostPlayBtn.setButtonText (U8(u8"⏸ 暂停")); dbg ("mixer-cmd: play"); }
        else if (op == "pause") { engine.setPlaying (false); playBtn.setButtonText (U8(u8"▶ 播放")); hostPlayBtn.setButtonText (U8(u8"▶ 播放")); dbg ("mixer-cmd: pause"); }
        else if (op == "togglePlay") { engine.setPlaying (! engine.isPlaying()); const bool pl = engine.isPlaying(); playBtn.setButtonText (pl ? U8(u8"⏸ 暂停") : U8(u8"▶ 播放")); hostPlayBtn.setButtonText (pl ? U8(u8"⏸ 暂停") : U8(u8"▶ 播放")); dbg ("mixer-cmd: togglePlay -> " + juce::String ((int) pl)); }
        else if (op == "export") { saveStateToUserFile (juce::File (o->getProperty ("path").toString())); dbg ("mixer-cmd: export"); }
        else if (op == "import") { loadStateFromUserFile (juce::File (o->getProperty ("path").toString())); dbg ("mixer-cmd: import"); }
        else if (op == "addInsert")
        {
            const int t = o->getProperty ("t").toString().getIntValue();
            const juce::String nm = o->getProperty ("name").toString();
            auto mf = mixerInsertsFile();
            auto j = juce::JSON::parse (mf.loadFileAsString());
            auto* jo = j.getDynamicObject();
            if (jo != nullptr && nm.isNotEmpty())
            {
                const juce::String key (t);
                juce::Array<juce::var> arr;
                if (auto* oa = jo->getProperty (key).getArray()) arr = *oa;
                auto* e = new juce::DynamicObject(); e->setProperty ("name", nm);
                arr.add (juce::var (e));
                jo->setProperty (key, arr);
                mf.replaceWithText (juce::JSON::toString (j, false));
                dbg ("mixer-cmd: addInsert t=" + key + " " + nm);
                reloadMixerInserts();
            }
        }
    }
    void reloadMixerInserts()
    {
        clearParamWatchers();
        insertEditorWins.clear();
        { const juce::SpinLock::ScopedLockType vmAutoSl (engine.vmAutoLock); engine.vmAutos.clear(); }
        for (int t = 0; t < 32; ++t)
        {
            for (int i = 0; i < engine.kMaxFxChain; ++i) engine.setTrackFxAt (t, i, nullptr);
            engine.trackFxCount[t].store (0);
        }
        for (auto& v : trackFxOwners) v.clear();
        insertPlugins.clear();
        loadMixerInserts();
    }

    static juce::String vmSanitize (juce::String s) { return s.retainCharacters ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"); }
    static juce::File vmSvpFile() { return juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile ("Image-Line").getChildFile ("FL Studio").getChildFile ("Presets").getChildFile ("Scores").getChildFile ("vmtest.svp"); }
    static juce::String vmReadSvpText() { auto t = vmSvpFile().loadFileAsString(); while (t.length() > 0 && (t.endsWithChar ('\0') || t.endsWithChar ('\n') || t.endsWithChar (' ') || t.endsWithChar ('\r'))) t = t.dropLastCharacters (1); return t; }

    void resetPluginParams (juce::AudioPluginInstance* inst)
    {
        if (inst == nullptr) return;
        for (auto* prm : inst->getParameters()) if (prm != nullptr) prm->setValueNotifyingHost (prm->getDefaultValue());
        dbg ("plugin params reset: " + inst->getName());
    }

    void showPluginContextMenu (juce::AudioPluginInstance* inst)
    {
        if (inst == nullptr) return;
        juce::PopupMenu m;
        m.addItem (1, U8(u8"重置"));
        auto& ps = inst->getParameters();
        auto lt = lastTouched.find (inst);
        int lastIdx = lt != lastTouched.end() ? lt->second : -1;
        if (lastIdx >= 0 && lastIdx < ps.size() && ps[lastIdx] != nullptr)
            m.addItem (2, U8(u8"添加「") + ps[lastIdx]->getName (64).trim() + U8(u8"」到 VM 自动化"));
        else
            m.addItem (3, U8(u8"（先在插件界面动一下要自动化的旋钮，再右键）"), false);
        juce::PopupMenu sub;
        sub.addItem (4, U8(u8"（列出全部参数）"));
        for (int i = 0; i < ps.size(); ++i)
        {
            juce::String nm = ps[i] != nullptr ? ps[i]->getName (64).trim() : juce::String();
            if (nm.isEmpty()) nm = "param " + juce::String (i);
            sub.addItem (100 + i, nm);
        }
        m.addSubMenu (U8(u8"添加到 VM 自动化"), sub);
        juce::Component::SafePointer<MainComponent> safe (this);
        m.showMenuAsync (juce::PopupMenu::Options(), [safe, inst] (int r)
        {
            if (safe == nullptr || r == 0) return;
            if (r == 1) safe->resetPluginParams (inst);
            else if (r == 2) { auto it = safe->lastTouched.find (inst); if (it != safe->lastTouched.end()) safe->addVmAutomation (inst, it->second); }
            else if (r == 4) { auto& ppp = inst->getParameters(); juce::PopupMenu sub2; for (int i = 0; i < ppp.size(); ++i) sub2.addItem (200 + i, ppp[i] != nullptr ? ppp[i]->getName (64).trim() : ("param " + juce::String (i))); sub2.showMenuAsync (juce::PopupMenu::Options(), [safe, inst] (int rr) { if (safe != nullptr && rr >= 200) safe->addVmAutomation (inst, rr - 200); }); }
            else if (r >= 200) safe->addVmAutomation (inst, r - 200);
        });
    }

    void addVmAutomation (juce::AudioPluginInstance* inst, int paramIndex)
    {
        auto& ps = inst->getParameters();
        if (paramIndex < 0 || paramIndex >= ps.size() || ps[paramIndex] == nullptr) return;
        auto* prm = ps[paramIndex];
        int tr = -1; juce::String pn;
        for (auto& ip : insertPlugins) if (ip.inst == inst) { tr = ip.track; pn = ip.name; break; }
        if (tr < 0) { dbg ("vm: inst is not an insert"); return; }
        const juce::String vmn = "vocalMode_" + vmSanitize (pn) + "_" + vmSanitize (prm->getName (64));
        const double v0 = (double) prm->getValue() * 150.0;
        {
            const juce::SpinLock::ScopedLockType vmAutoSl (engine.vmAutoLock);
            for (auto it = engine.vmAutos.begin(); it != engine.vmAutos.end();)
                if (it->name == vmn) it = engine.vmAutos.erase (it); else ++it;
            SvAudioEngine::VmAuto au; au.param = prm; au.name = vmn; au.track = tr;
            au.pts = { 0.0, v0, 705600000.0, v0 };
            engine.vmAutos.push_back (au);
        }
        dbg ("vm added (bridge): " + vmn + " = " + juce::String (v0, 2));
        vmBridgeSend (tr, vmn, v0);
    }

    // [2026-12-22] VM 自动化还须写进 SV 的**活工程**（盘上的 svp 只是 SVDaw 的本地映射）：
    //   经 AKDAgent 桥（文件通道）发 run_script 给 SV 的 Lua API。
    //   异步：timerCallback 里轮询 res 文件（同进程，不能阻塞消息线程等桥）。
    juce::String vmBridgePendingId, vmBridgePendingName;
    juce::int64 vmBridgeSentAt = 0, vmBridgeSeq = 0;

    static juce::File vmBridgeIpcDir() { return juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("AKDAgent").getChildFile ("ipc"); }

    void vmBridgeWriteReq (const juce::String& id, const juce::String& op, juce::var args)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("v", 1);
        o->setProperty ("seq", (double) juce::Time::currentTimeMillis());
        o->setProperty ("id", id);
        o->setProperty ("op", op);
        o->setProperty ("args", args);
        auto dir = vmBridgeIpcDir();
        auto req = dir.getChildFile ("akdagent-req-sv.json");
        auto tmp = dir.getChildFile ("akdagent-req-sv.json.svdaw-tmp");
        if (! tmp.replaceWithText (juce::JSON::toString (juce::var (o), false)))
        {
            dbg ("vm bridge: request write failed");
            return;
        }
        tmp.moveFileTo (req);
    }

    void vmBridgeSend (int tr, const juce::String& vmn, double v0)
    {
        juce::String code;
        code << "local p=SV:getProject() p:newUndoRecord() local tr=p:getTrack(" << juce::String (tr + 1) << ")"
             << " local n=0 for gi=1,tr:getNumGroups() do local g=tr:getGroupReference(gi):getTarget()"
             << " local a=g:getParameter(\"" << vmn << "\")"
             << " if a~=nil then a:removeAll() a:add(0," << juce::String (v0, 3) << ") a:add(705600000," << juce::String (v0, 3) << ") n=n+1 end end"
             << " return {ok=true,n=n}";
        const juce::int64 now = juce::Time::currentTimeMillis();
        const juce::String id = "svdaw-" + juce::String (now) + "-" + juce::String (++vmBridgeSeq);
        auto* a = new juce::DynamicObject();
        a->setProperty ("code", code);
        vmBridgeWriteReq (id, "run_script", juce::var (a));
        vmBridgePendingId = id;
        vmBridgePendingName = vmn;
        vmBridgeSentAt = now;
        dbg ("vm bridge: sent " + vmn + " = " + juce::String (v0, 2));
    }

    void pollVmBridge()
    {
        if (vmBridgePendingId.isEmpty()) return;
        auto rf = vmBridgeIpcDir().getChildFile ("akdagent-res-sv.json");
        auto txt = rf.loadFileAsString();
        if (txt.isNotEmpty())
        {
            auto r = juce::JSON::parse (txt);
            auto* ro = r.getDynamicObject();
            if (ro != nullptr && ro->getProperty ("id").toString() == vmBridgePendingId)
            {
                const bool ok = (bool) ro->getProperty ("ok");
                if (ok) dbg ("vm bridge: wrote " + vmBridgePendingName + " OK");
                else dbg ("vm bridge: FAILED " + vmBridgePendingName + " " + ro->getProperty ("error").toString().substring (0, 300));
                vmBridgePendingId = {};
                return;
            }
        }
        if (juce::Time::currentTimeMillis() - vmBridgeSentAt > 8000)
        {
            dbg ("vm bridge: TIMEOUT " + vmBridgePendingName);
            vmBridgePendingId = {};
        }
    }

    // [2026-12-22] VM 曲线读取：走 SV 插件的**状态块**（instance->getStateInformation，取当前内存状态）
    //   VC2! → XML → <IComponent> JUCE base64 → outer JSON {projectPath, projectContent, ...}
    //   projectContent 是完整工程 JSON；SV2 没有主组 ⇒ 每轨遍历所有组：
    //   track.mainGroup（若有）+ track.groups[]（groupID → library[].uuid 的组定义）。
    static juce::String svStateOuterText (const juce::MemoryBlock& state)
    {
        const int size = (int) state.getSize();
        const auto* bytes = static_cast<const juce::uint8*> (state.getData());
        if (size < 16 || juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes), 4) != "VC2!") return {};
        juce::uint32 xmlLen = 0;
        std::memcpy (&xmlLen, bytes + 4, 4);
        if ((int) xmlLen <= 0 || (int) xmlLen > size - 8) return {};
        const juce::String xml = juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes + 8), (int) xmlLen);
        const int open = xml.indexOf ("<IComponent>");
        const int close = xml.indexOf ("</IComponent>");
        if (open < 0 || close <= open) return {};
        juce::MemoryBlock blob;
        if (! blob.fromBase64Encoding (xml.substring (open + 12, close).removeCharacters ("\r\n\t "))) return {};
        juce::String text = juce::String::fromUTF8 (static_cast<const char*> (blob.getData()), (int) blob.getSize());
        const int nul = text.indexOfChar (0);
        if (nul >= 0) text = text.substring (0, nul);
        return text;
    }

    // 换掉 IComponent 里的 outer JSON 文本，保留原 blob 的 NUL 后 tail（JUCEPrivateData…）
    static juce::MemoryBlock svStateRebuildWithOuterText (const juce::MemoryBlock& state, const juce::String& newOuterText)
    {
        juce::MemoryBlock out;
        const int size = (int) state.getSize();
        const auto* bytes = static_cast<const juce::uint8*> (state.getData());
        if (size < 16 || juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes), 4) != "VC2!") return out;
        juce::uint32 xmlLen = 0; std::memcpy (&xmlLen, bytes + 4, 4);
        if ((int) xmlLen <= 0 || (int) xmlLen > size - 8) return out;
        const juce::String xml = juce::String::fromUTF8 (reinterpret_cast<const char*> (bytes + 8), (int) xmlLen);
        const int open = xml.indexOf ("<IComponent>"), close = xml.indexOf ("</IComponent>");
        if (open < 0 || close <= open) return out;
        juce::MemoryBlock blob;
        if (! blob.fromBase64Encoding (xml.substring (open + 12, close).removeCharacters ("\r\n\t "))) return out;
        const char* bd = static_cast<const char*> (blob.getData());
        const int blobSize = (int) blob.getSize();
        int nul = 0; while (nul < blobSize && bd[nul] != 0) ++nul;
        const int jlen = newOuterText.getNumBytesAsUTF8();
        juce::MemoryBlock nb ((size_t) jlen + (size_t) (blobSize - nul));
        std::memcpy (nb.getData(), newOuterText.toRawUTF8(), (size_t) jlen);
        std::memcpy (static_cast<char*> (nb.getData()) + jlen, bd + nul, (size_t) (blobSize - nul));
        const juce::String b64 = nb.toBase64Encoding();
        const juce::String newXml = xml.substring (0, open + 12) + b64 + xml.substring (close);
        const int xb = newXml.getNumBytesAsUTF8();
        out.setSize ((size_t) xb + 9, false);
        auto* o = static_cast<char*> (out.getData());
        std::memcpy (o, "VC2!", 4);
        juce::uint32 l32 = (juce::uint32) xb; std::memcpy (o + 4, &l32, 4);
        std::memcpy (o + 8, newXml.toRawUTF8(), (size_t) xb);
        o[8 + xb] = 0;
        return out;
    }

    static juce::var svStateProjectJson (const juce::MemoryBlock& state)
    {
        auto outer = juce::JSON::parse (svStateOuterText (state));
        auto* oo = outer.getDynamicObject(); if (oo == nullptr) return {};
        auto pc = oo->getProperty ("projectContent");
        if (pc.isString()) return juce::JSON::parse (pc.toString());
        if (pc.isObject()) return pc;
        return {};
    }

    // [2026-12-23] SV2 自带播放头：用户在 SV2 界面点播放时 SVDaw 的 playing/samplePos 不动 (0/0)
    //   ⇒ 经桥每 ~300ms 读 SV:getPlayback():getPlayhead() (秒) / getStatus() → engine.vmBlickOverride。
    juce::String vmPlayId;
    juce::int64 vmPlaySentAt = 0, vmPlayNextAt = 0, vmPlaySeq = 0;

    void pollVmPlayhead()
    {
        const juce::int64 now = juce::Time::currentTimeMillis();
        if (vmPlayId.isNotEmpty())
        {
            auto txt = vmBridgeIpcDir().getChildFile ("akdagent-res-sv.json").loadFileAsString();
            if (txt.isNotEmpty())
            {
                auto r = juce::JSON::parse (txt);
                auto* ro = r.getDynamicObject();
                if (ro != nullptr && ro->getProperty ("id").toString() == vmPlayId)
                {
                    auto res = ro->getProperty ("result").getProperty ("result", juce::var());
                    auto* o = res.getDynamicObject();
                    double pos = -1.0;
                    if (o != nullptr)
                    {
                        const juce::String st = o->getProperty ("status").toString();
                        if (st == "playing" || st == "looping") pos = (double) o->getProperty ("playhead");
                    }
                    engine.vmBlickOverride.store (pos >= 0.0 ? pos * engine.getBpm() / 60.0 * 705600000.0 : -1.0);
                    vmPlayId = {};
                    vmPlayNextAt = now + 150;
                }
            }
            if (vmPlayId.isNotEmpty() && now - vmPlaySentAt > 4000) { vmPlayId = {}; vmPlayNextAt = now + 1000; }
            return;
        }
        if (now < vmPlayNextAt) return;
        if (vmBridgePendingId.isNotEmpty()) return;      // 写请求优先
        if (engine.vmAutos.empty()) return;
        const juce::String id = "svdaw-play-" + juce::String (now) + "-" + juce::String (++vmPlaySeq);
        auto* a = new juce::DynamicObject();
        a->setProperty ("code", "local pb=SV:getPlayback() return {status=pb:getStatus(), playhead=pb:getPlayhead()}");
        a->setProperty ("readonly", true);
        vmBridgeWriteReq (id, "run_script", juce::var (a));
        vmPlayId = id; vmPlaySentAt = now;
    }

    void refreshVmAutosFromState()
    {
        if (instance == nullptr) return;
        juce::MemoryBlock mb;
        instance->getStateInformation (mb);
        auto proj = svStateProjectJson (mb);
        auto* po = proj.getDynamicObject();
        if (po == nullptr) { dbg ("vm state: no projectContent (" + juce::String ((int) mb.getSize()) + " bytes)"); return; }

        struct VmSeg { double on = 0.0, en = -1.0; std::vector<std::pair<double,double>> pts; };
        std::map<std::string, std::vector<VmSeg>> curves;
        auto addGroupDef = [&curves] (const juce::var& gv, double on, double en)
        {
            auto* gd = gv.getDynamicObject(); if (gd == nullptr) return;
            auto* vo = gd->getProperty ("vocalModes").getDynamicObject(); if (vo == nullptr) return;
            for (auto& kv : vo->getProperties())
            {
                auto* eo = kv.value.getDynamicObject(); if (eo == nullptr) continue;
                auto* pa = eo->getProperty ("points").getArray(); if (pa == nullptr) continue;
                VmSeg s; s.on = on; s.en = en;
                for (int i = 0; i + 1 < pa->size(); i += 2)
                    s.pts.push_back ({ (double) pa->getReference (i), (double) pa->getReference (i + 1) });
                curves[kv.name.toString().toStdString()].push_back (std::move (s));
            }
        };
        auto* lib = po->getProperty ("library").getArray();
        auto* ta = po->getProperty ("tracks").getArray();
        if (ta != nullptr) for (auto& tv : *ta)
        {
            auto* to = tv.getDynamicObject(); if (to == nullptr) continue;
            double mon = 0.0, men = -1.0;
            if (auto* mr = to->getProperty ("mainRef").getDynamicObject())
            {
                mon = (double) mr->getProperty ("blickAbsoluteBegin");
                men = (double) mr->getProperty ("blickAbsoluteEnd");
            }
            addGroupDef (to->getProperty ("mainGroup"), mon, men);
            if (auto* ga = to->getProperty ("groups").getArray())
                for (auto& g : *ga)
                {
                    auto* go = g.getDynamicObject(); if (go == nullptr) continue;
                    const juce::String gid = go->getProperty ("groupID").toString();
                    const double on = (double) go->getProperty ("blickAbsoluteBegin");
                    const double en = (double) go->getProperty ("blickAbsoluteEnd");
                    if (lib != nullptr) for (auto& lv : *lib)
                    { auto* lo = lv.getDynamicObject(); if (lo != nullptr && lo->getProperty ("uuid").toString() == gid) addGroupDef (lv, on, en); }
                }
        }
        if (lib != nullptr) for (auto& lv : *lib) addGroupDef (lv, 0.0, -1.0);

        const juce::SpinLock::ScopedLockType vmAutoSl (engine.vmAutoLock);
        engine.vmAutos.clear();
        for (auto& ip : insertPlugins)
        {
            if (ip.inst == nullptr) continue;
            auto& ps = ip.inst->getParameters();
            for (int i = 0; i < ps.size(); ++i)
            {
                if (ps[i] == nullptr) continue;
                const juce::String vmn = "vocalMode_" + vmSanitize (ip.name) + "_" + vmSanitize (ps[i]->getName (64));
                auto it = curves.find (vmn.toStdString());
                if (it == curves.end()) it = curves.find (vmn.substring (10).toStdString());   // SV 存 vocalModes 时不带 vocalMode_ 前缀
                if (it == curves.end()) continue;
                std::vector<std::pair<double,double>> all;
                for (auto& sg : it->second)
                    for (auto& pv : sg.pts)
                        if (pv.first >= sg.on - 0.5 && (sg.en < 0.0 || pv.first <= sg.en + 0.5)) all.push_back (pv);
                if (all.size() < 2) continue;
                std::sort (all.begin(), all.end());
                std::vector<double> pts; pts.reserve (all.size() * 2);
                for (auto& pv : all) { pts.push_back (pv.first); pts.push_back (pv.second); }
                SvAudioEngine::VmAuto au; au.param = ps[i]; au.name = vmn; au.track = ip.track;
                au.pts = std::move (pts);
                engine.vmAutos.push_back (au);
            }
        }
        juce::String sum = "n=" + juce::String ((int) engine.vmAutos.size());
        for (auto& au : engine.vmAutos) sum << " " << au.name << ":" << (int) au.pts.size();
        static juce::String lastVmSum;
        if (sum != lastVmSum) { lastVmSum = sum; dbg ("vm state: " + sum); }
    }

    void showPluginMenu()
    {
        juce::PopupMenu m;
        if (insertPlugins.empty()) m.addItem (0, U8(u8"（没有已加载的插入插件）"), false);
        for (size_t i = 0; i < insertPlugins.size(); ++i)
            m.addItem ((int) i + 1, U8(u8"轨 ") + juce::String (insertPlugins[i].track) + U8(u8" · ") + insertPlugins[i].name);
        juce::Component::SafePointer<MainComponent> safe (this);
        m.showMenuAsync (juce::PopupMenu::Options(), [safe] (int r)
        {
            if (safe == nullptr || r <= 0 || r > (int) safe->insertPlugins.size()) return;
            safe->openPluginEditor (safe->insertPlugins[(size_t) (r - 1)].inst);
        });
    }

    void openPluginEditor (juce::AudioPluginInstance* inst)
    {
        if (inst == nullptr) return;
        for (auto& w : insertEditorWins)
            if (w != nullptr && w->inst == inst) { w->setVisible (true); w->toFront (true); return; }
        if (! inst->hasEditor()) { dbg ("plugin has no editor: " + inst->getName()); return; }
        auto* ed = inst->createEditorIfNeeded();
        if (ed == nullptr) { dbg ("createEditorIfNeeded returned null: " + inst->getName()); return; }
        auto holder = std::make_unique<PluginEditorHolder>();
        holder->ed.reset (ed);
        holder->addAndMakeVisible (ed);   // [2026-12-22] 忘了 add → 编辑器没显示（窗口全黑）
        holder->onRightClick = [this, inst] { showPluginContextMenu (inst); };
        holder->attachRightClick();
        holder->setSize (juce::jmax (240, ed->getWidth()), juce::jmax (160, ed->getHeight()));
        auto w = std::make_unique<PluginWin> (inst->getName());
        w->inst = inst;
        w->setUsingNativeTitleBar (true);
        w->setContentOwned (holder.release(), true);
        w->setResizable (true, false);
        w->centreWithSize (w->getWidth(), w->getHeight());
        w->setVisible (true);
        insertEditorWins.push_back (std::move (w));
        {
            HWND top = (HWND) insertEditorWins.back()->getWindowHandle();
            std::function<void()> cb = [this, inst] { showPluginContextMenu (inst); };
            EnumChildWindows (top, [] (HWND ch, LPARAM) -> BOOL {
                wchar_t cls[256]; GetClassNameW (ch, cls, 256);
                // 只挂插件自己的视图窗口（FabFilter 等）；JUCE 内部窗口也挂上无妨
                g_pluginRc[ch] = nullptr;
                SetWindowSubclass (ch, svdawPluginSubProc, 1, 0);
                dbg ("plugin editor hwnd subclassed: " + juce::String (cls));
                return TRUE;
            }, 0);
            for (auto& kv : g_pluginRc) if (kv.second == nullptr) kv.second = cb;
        }
        dbg ("plugin editor opened: " + inst->getName());
    }

    juce::File defaultStateFile() const
    {
        return juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                    .getParentDirectory().getChildFile ("svdaw-last-state.bin");
    }
    juce::File restoreStateFile() const
    {
        return stateInPath.isNotEmpty() ? juce::File (stateInPath) : defaultStateFile();
    }
    juce::File saveStateFile() const
    {
        return stateOutPath.isNotEmpty() ? juce::File (stateOutPath) : defaultStateFile();
    }

    void saveStateNow()
    {
        if (instance == nullptr) return;

        juce::MemoryBlock mb;
        const auto t0 = juce::Time::getMillisecondCounterHiRes();
        instance->getStateInformation (mb);
        const double ms = juce::Time::getMillisecondCounterHiRes() - t0;

        auto f = saveStateFile();
        if (f.replaceWithData (mb.getData(), mb.getSize()))
            dbg ("state saved: " + juce::String ((int) mb.getSize()) + " bytes in "
                 + juce::String (ms, 0) + " ms -> " + f.getFullPathName());
        else
            dbg ("state save FAILED: " + f.getFullPathName());
    }

    void restoreStateIfAny()
    {
        if (instance == nullptr) return;

        auto f = restoreStateFile();
        if (stateInPath.isEmpty())
        {
            // [2026-12-23] 每次打开 = 新工程：默认不恢复上次状态，固定用空工程状态块（--state 仍可指定要打开的工程）
            auto emptyState = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory().getChildFile ("svdaw-empty-state.bin");
            if (emptyState.existsAsFile()) f = emptyState;
            else dbg ("empty state missing: " + emptyState.getFullPathName());
        }
        if (! f.existsAsFile() || f.getSize() == 0) return;

        juce::MemoryBlock mb;
        if (! f.loadFileAsData (mb))
        {
            dbg ("state load failed: " + f.getFullPathName());
            return;
        }

        const auto t0 = juce::Time::getMillisecondCounterHiRes();

        // --sv-layout：就地改状态块里 sessionConfiguration.channelLayout
        //   （2026-11-15 实测结论：SV2 的"合并 / 分轨"就是这个字段，0x20000012 = 输出各音轨）
        if (svLayoutValue != 0)
        {
            if (patchStateChannelLayout (mb, svLayoutValue))
                dbg ("sv-layout: channelLayout -> " + juce::String ((juce::int64) svLayoutValue)
                     + " (0x" + juce::String::toHexString ((juce::int64) svLayoutValue) + ")");
            else
                dbg ("sv-layout: patch FAILED (这份状态不像 SV2 的 JSON 状态)");
        }

        // [AKDAGENT 2026-12-17] startup: if state has 0x20000011 (merge) -> switch once to 0x20000012 (separate)
        if (svLayoutValue == 0)
        {
            juce::uint32 curLayout = 0;
            if (readStateChannelLayout (mb, curLayout) && curLayout == 0x20000011u)
            {
                if (patchStateChannelLayout (mb, 0x20000012u))
                {
                    svLayoutValue = 0x20000012u;   // second pass of the two-pass restore also uses the new layout
                    dbg ("auto layout: state had 0x20000011 (merge) -> switched to 0x20000012 (separate)");
                }
                else
                    dbg ("auto layout: patch 0x20000011 -> 0x20000012 FAILED");
            }
        }

        instance->setStateInformation (mb.getData(), (int) mb.getSize());
        const double ms = juce::Time::getMillisecondCounterHiRes() - t0;

        dbg ("state restored: " + juce::String ((int) mb.getSize()) + " bytes in "
             + juce::String (ms, 0) + " ms <- " + f.getFullPathName());
    }
    // --load <关键词> 冒烟测试：命中就自动载入（正常使用不传）
    void maybeAutoLoad()
    {
        if (autoLoadNeedle.isEmpty() || instance != nullptr) return;
        dbg ("autoLoad needle=" + autoLoadNeedle + "  entries=" + juce::String ((int) chooser.getEntries().size()));
        for (auto& e : chooser.getEntries())
            if (e.file.getFullPathName().containsIgnoreCase (autoLoadNeedle)
                || e.label.containsIgnoreCase (autoLoadNeedle))
            { loadPlugin (e); return; }
    }
    juce::String stateInPath;      // --state <file>：从这份状态块还原
    juce::String stateOutPath;     // --save-state <file>：保存到这份（验证「SV 认了什么布局」）
    int quitAfterMs = 0;           // --quit-after <ms>：到点存状态并退出（无人值守测试）
    int playDelayMs = 0;           // --play-delay <ms>：延迟起播（等 SV 渲染完）
    int playRestartMs = 0;         // --play-restart <ms>：到点回零重播（渲染完才有声）
        double playFromSec = 0.0;   // --play-from <秒>：从该时间点起播（选区起）
        double offlineFrom = 0, offlineTo = 0; int offlineBus = -1; int offlineDelayMs = 15000;   // --offline-render <from> <to> [--offline-bus N|all] [--offline-delay ms]
    bool playheadTraceArg = false; // --playhead-trace：记录插件是否来问 transport
    bool restoreEarly = true;      // --restore-early / --restore-once：协商总线之前先灌一次状态
    bool restoreLate  = true;      // --restore-late  / --restore-once：设备跑起来后再灌一次
    juce::uint32 svLayoutValue = 0; // --sv-layout separate|merge|0x…：改状态里的 channelLayout
    bool debugLog = false;
    bool dumpParams = false;   // --dump-params：把插件参数名写进日志
    bool autoPlay = false;     // --play：载入后直接开始播放
    bool silentCaptureArg = false;   // --silent-capture：录制期间不出声
    juce::String instrumentNeedle;   // --instrument <关键词>：再挂一个插件当乐器
    juce::String svpArg;       // --svp <path>：启动就解析该工程（冒烟测试）
    bool instrumentMidiArg = false;   // --instrument-midi：乐器槽播放时发测试音
    int relayoutAfterMs = 0;       // --relayout-after <ms>：延迟重新应用总线布局（供断点观察）
    bool monoBusesArg = false;     // --mono-buses：16 条输出全设 mono
    bool detachedEditor = false;   // --detached：插件编辑器开独立窗口（试 WebView2 白屏）
    bool noRestore = false;    // --no-restore：不还原上次的工程状态（UI 布局坏了时用）
    int monitorBusArg = 0;     // --monitor-bus N：把第 N 条总线送到声卡（0 起）         // --debug：把 UI/峰值写进 svdaw-log.txt
    juce::String trackGainArg;   // --track-gain "0=3.18,1=0.89"：开场设 per-track gain (dB) ← 自动混音回写口
    float masterGainArg = 0.0f;   // --master-gain <dB>：总输出增益（自动混音 masterGain）
    juce::String trackEqArg, trackCompArg;   // --track-eq "t:freq:gainDb:Q" / --track-comp "t:thrDb:ratio"
    juce::String autoLoadNeedle;   // --load <关键词>：冒烟测试用，命中就自动载入
        juce::String mixProjectArg;   // --mix-project <svp>：读 svp 的 scriptData.mixer → 应用每轨 gain/mute/solo
        bool mixDumpArg = false;      // --mix-dump：把当前每轨 gain/pan/mute/solo 打到日志

    PluginChooser chooser;
    EditorHost    host;

    juce::AudioDeviceManager deviceManager;
    SvAudioEngine            engine;
    MeterStrip               meters { engine };
    juce::Label              splitHint;   // [AKDAGENT 2026-12-17] 通道布局提醒 -> must pick 各音轨
    juce::TextButton         playBtn   { U8(u8"▶ 播放") };
    juce::TextButton         rewindBtn { U8(u8"■ 回零") };
    juce::TextButton         svpBtn    { U8(u8"读取工程 .svp") };
    juce::TextButton         connBtn   { U8(u8"连接") };
    juce::TextButton         unhideBtn { juce::String::fromUTF8 (u8"\u63c0\u7f51\u9875") };   // --svhook：掀开 SV 藏起来的 webview
    juce::Label              timeLabel;

    SvpPanel                 svpPanel;
    ConnectionsPanel         connPanel { engine };
    svp::Project             svpProject;
    std::unique_ptr<juce::FileChooser> svpChooser;
    juce::TextButton         mixerBtn  { U8(u8"混音台") };
    juce::TextButton         saveBtn   { U8(u8"保存工程…") };
    juce::TextButton         loadBtn   { U8(u8"加载工程…") };
    std::unique_ptr<juce::FileChooser> saveProjChooser, loadProjChooser;
    juce::TextButton         plugBtn   { U8(u8"插件") };
    juce::TextButton         hostPlayBtn { U8(u8"▶ 播放") };   // [2026-12-23] 下方播放按钮 → 宿主 transport → SV 跟随宿主
    juce::TextButton         exportAudioBtn { U8(u8"导出音频") };
    juce::int64 exportStopFrames = -1;
    std::unique_ptr<juce::FileChooser> exportAudioChooser;
    struct InsertPlug { int track = 0; juce::String name; juce::AudioPluginInstance* inst = nullptr; };
    std::vector<InsertPlug> insertPlugins;
    struct PluginEditorHolder final : juce::Component
    {
        std::unique_ptr<juce::AudioProcessorEditor> ed;
        std::function<void()> onRightClick;
        void paint (juce::Graphics&) override {}
        void resized() override { if (ed != nullptr) ed->setBounds (getLocalBounds()); }
        void mouseDown (const juce::MouseEvent& e) override { if (e.mods.isPopupMenu() && onRightClick) onRightClick(); }
        void attachRightClick() { if (ed != nullptr) ed->addMouseListener (this, true); }
    };
    struct PluginWin final : juce::DocumentWindow
    {
        juce::AudioPluginInstance* inst = nullptr;
        PluginWin (const juce::String& nm) : juce::DocumentWindow (nm, SvColours::bg0, juce::DocumentWindow::allButtons) {}
        void closeButtonPressed() override { setVisible (false); }
    };
    std::vector<std::unique_ptr<PluginWin>> insertEditorWins;
    // [2026-12-22] JUCE 混音台窗口（同一进程：直接读 engine / insertPlugins）
    struct MixerWin final : juce::DocumentWindow
    {
        MixerWin() : juce::DocumentWindow (U8(u8"混音台"), SvColours::bg0, juce::DocumentWindow::allButtons) {}
        void closeButtonPressed() override { setVisible (false); }
    };
    std::unique_ptr<MixerWin> mixerWin;
    struct MixerPanel final : juce::Component
    {
        MainComponent* mc = nullptr;
        struct TrUI { juce::String name; std::unique_ptr<juce::Slider> gain, pan; std::unique_ptr<juce::TextButton> mute, solo; std::unique_ptr<juce::Label> title, vm; };
        std::vector<TrUI> trs;
        MixerPanel (MainComponent* m) : mc (m)
        {
            auto root = juce::JSON::parse (MainComponent::vmReadSvpText());
            auto* ta = root.getDynamicObject() != nullptr ? root.getProperty ("tracks", {}).getArray() : nullptr;
            int n = ta != nullptr ? juce::jmin (ta->size(), 8) : 0;
            for (int i = 0; i < n; ++i)
            {
                TrUI u; auto* td = ta->getReference (i).getDynamicObject(); if (td == nullptr) continue;
                u.name = td->getProperty ("name").toString();
                u.title = std::make_unique<juce::Label>(); u.title->setText (u.name, juce::dontSendNotification); addAndMakeVisible (*u.title);
                u.gain = std::make_unique<juce::Slider>(); u.gain->setRange (-15.0, 15.0, 0.1); u.gain->setValue (mc->engine.getTrackGainDb (i), juce::dontSendNotification); u.gain->setSliderStyle (juce::Slider::LinearVertical); u.gain->setTextBoxStyle (juce::Slider::TextBoxBelow, false, 60, 16); addAndMakeVisible (*u.gain);
                { auto* gs = u.gain.get(); gs->onValueChange = [this, i, gs] { mc->engine.setTrackGainDb (i, (float) gs->getValue()); }; }
                u.pan = std::make_unique<juce::Slider>(); u.pan->setRange (-100.0, 100.0, 1.0); u.pan->setValue ((double) mc->engine.getTrackPan (i) * 100.0, juce::dontSendNotification); u.pan->setTextBoxStyle (juce::Slider::NoTextBox, false, 0, 0); addAndMakeVisible (*u.pan);
                { auto* ps = u.pan.get(); ps->onValueChange = [this, i, ps] { mc->engine.setTrackPan (i, (float) (ps->getValue() / 100.0)); }; }
                u.mute = std::make_unique<juce::TextButton> ("M"); u.mute->setClickingTogglesState (true); u.mute->setToggleState (mc->engine.getTrackMute (i), juce::dontSendNotification); addAndMakeVisible (*u.mute);
                { auto* b = u.mute.get(); b->onClick = [this, i, b] { mc->engine.setTrackMute (i, b->getToggleState()); }; }
                u.solo = std::make_unique<juce::TextButton> ("S"); u.solo->setClickingTogglesState (true); u.solo->setToggleState (mc->engine.getTrackSolo (i), juce::dontSendNotification); addAndMakeVisible (*u.solo);
                { auto* b = u.solo.get(); b->onClick = [this, i, b] { mc->engine.setTrackSolo (i, b->getToggleState()); }; }
                juce::String vmTxt;
                if (auto* vmo = td->getProperty ("mainGroup").getDynamicObject() != nullptr ? td->getProperty ("mainGroup").getDynamicObject()->getProperty ("vocalModes").getDynamicObject() : nullptr)
                    for (auto& kv : vmo->getProperties()) vmTxt << kv.name.toString() << "  ";
                u.vm = std::make_unique<juce::Label>(); u.vm->setText (vmTxt, juce::dontSendNotification); u.vm->setFont (juce::Font (11.0f)); addAndMakeVisible (*u.vm);
                trs.push_back (std::move (u));
            }
            setSize (juce::jmax (460, (int) trs.size() * 170), 420);
        }
        void paint (juce::Graphics& g) override { g.fillAll (SvColours::bg0); }
        void resized() override
        {
            for (size_t i = 0; i < trs.size(); ++i)
            {
                auto& u = trs[i]; auto col = getLocalBounds().removeFromLeft (170).reduced (4, 2).withX ((int) i * 170 + 4);
                u.title->setBounds (col.removeFromTop (20));
                auto b = col.removeFromTop (24); u.mute->setBounds (b.removeFromLeft (50)); u.solo->setBounds (b.removeFromLeft (50));
                u.pan->setBounds (col.removeFromTop (20));
                u.gain->setBounds (col.removeFromTop (200));
                u.vm->setBounds (col.removeFromTop (60));
            }
        }
    };
    void showMixerWindow()
    {
        if (mixerWin == nullptr)
        {
            // [2026-12-22] 混音台 = JUCE WebBrowserComponent（WebView2）页面 mixer.html（http://127.0.0.1:34569/）
            juce::StreamingSocket sock; const bool up = sock.connect ("127.0.0.1", 34569, 300); sock.close();
            if (! up)
            {
                auto exeDir = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory();
                auto docs = exeDir.getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory().getParentDirectory();
                auto script = docs.getChildFile ("SVAgent").getChildFile ("tools").getChildFile ("automix").getChildFile ("mixer.cjs");
                if (! script.existsAsFile()) script = akdAutomixDir().getChildFile ("mixer.cjs");
                juce::ChildProcess cp;
                if (script.existsAsFile()) cp.start ("cmd.exe /c start \"\" /min node \"" + script.getFullPathName() + "\"");
                for (int i = 0; i < 50; ++i) { juce::Thread::sleep (100); juce::StreamingSocket s2; if (s2.connect ("127.0.0.1", 34569, 200)) { s2.close(); break; } }
            }
            mixerWin = std::make_unique<MixerWin>();
            mixerWin->setUsingNativeTitleBar (true);
            juce::WebBrowserComponent::Options opts;
            opts = opts.withBackend (juce::WebBrowserComponent::Options::Backend::webview2).withNativeIntegrationEnabled();
            auto* wb = new juce::WebBrowserComponent (opts);
            wb->goToURL (juce::String ("http://127.0.0.1:34569/"));
            mixerWin->setContentOwned (wb, true);
            mixerWin->centreWithSize (juce::jmax (1100, mixerWin->getWidth()), juce::jmax (700, mixerWin->getHeight()));
        }
        mixerWin->setVisible (true);
        mixerWin->toFront (true);
    }
    // [2026-12-22] 「右键那个旋钮」= 最近被摸过的参数（插件界面里拖动/点击都会报 parameterValueChanged）
    struct ParamWatch final : juce::AudioProcessorParameter::Listener
    {
        MainComponent* owner = nullptr; juce::AudioPluginInstance* inst = nullptr; int index = 0;
        void parameterValueChanged (int, float) override { if (owner != nullptr) owner->noteTouchedParam (inst, index); }
        void parameterGestureChanged (int idx, bool started) override { if (started && owner != nullptr) owner->noteTouchedParam (inst, index); }
    };
    std::vector<std::unique_ptr<ParamWatch>> paramWatchers;
    std::map<juce::AudioPluginInstance*, int> lastTouched;
    void noteTouchedParam (juce::AudioPluginInstance* inst, int idx) { lastTouched[inst] = idx; }
    void watchParams (juce::AudioPluginInstance* inst)
    {
        auto& ps = inst->getParameters();
        for (int i = 0; i < ps.size(); ++i)
            if (ps[i] != nullptr)
            { auto w = std::make_unique<ParamWatch>(); w->owner = this; w->inst = inst; w->index = i; ps[i]->addListener (w.get()); paramWatchers.push_back (std::move (w)); }
    }
    void clearParamWatchers()
    {
        for (auto& w : paramWatchers) if (w->inst != nullptr) { auto& ps = w->inst->getParameters(); if (w->index < ps.size() && ps[w->index] != nullptr) ps[w->index]->removeListener (w.get()); }
        paramWatchers.clear(); lastTouched.clear();
    }

    std::unique_ptr<juce::AudioPluginInstance> instrumentInstance;
    std::vector<std::unique_ptr<juce::AudioPluginInstance>> trackFxOwners[16];
    juce::String trackVstArg;
    juce::String fxSetArg;
    juce::AudioPluginFormatManager formatManager;
    std::unique_ptr<juce::AudioPluginInstance> instance;
};

//==============================================================================
class MainWindow final : public juce::DocumentWindow
{
public:
    MainWindow() : juce::DocumentWindow (U8(u8"音频模式"), SvColours::bg0, juce::DocumentWindow::allButtons)
    {
        setUsingNativeTitleBar (true);
        setContentOwned (new MainComponent(), true);
        centreWithSize (getWidth(), getHeight());
        setResizable (true, true);
        setVisible (true);
    }

    void closeButtonPressed() override { juce::JUCEApplication::getInstance()->systemRequestedQuit(); }
};

class SVDawApplication final : public juce::JUCEApplication
{
public:
    const juce::String getApplicationName() override    { return U8(u8"音频模式"); }
    const juce::String getApplicationVersion() override { return "0.1.0"; }
    bool moreThanOneInstanceAllowed() override          { return true; }

    void initialise (const juce::String&) override
    {
        // --wv-devtools：给 SV 的 WebView2 加参数，强制打开 DevTools（诊断用）
        for (auto& a : getCommandLineParameterArray())
            if (a == "--wv-devtools")
                ::SetEnvironmentVariableA ("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--auto-open-devtools-for-tabs");
        // 中文界面：换一个带 CJK 的默认字体，否则 JUCE 默认字体渲染成方块
        juce::LookAndFeel::getDefaultLookAndFeel()
            .setDefaultSansSerifTypefaceName ("Microsoft YaHei UI");

        // 全局换 SV 的观感（静态实例：比任何窗口活得久）
        static SvLookAndFeel svLnf;
        juce::LookAndFeel::setDefaultLookAndFeel (&svLnf);

        // --show-ara：把 ARA 变体也列进选择列表（默认隐藏）
        for (auto& a : getCommandLineParameterArray())
            if (a == "--show-ara") gShowAra = true;

        // ⭐ WebView2 的 user data folder —— 2026-11-15 实测**这就是设置页白屏的原因**
        //
        //   SV2 自己算的路径是 %TEMP%\webview2_temp_<宿主标签>\EBWebView；我们这种"未识别宿主"
        //   拿到的是 webview2_temp_Unknown —— 那个目录**永远建不出来**（Edge 只用不写）：
        //     基线：Chrome_WidgetWin_0 = 0×0 隐藏，SV 从不给它尺寸 ⇒ 设置页那块只剩白底。
        //     用 --wv-profile / 默认私有目录：profile 正常生成，SV 立刻把 webview 摆到
        //     设置页那块区域（实测 800×463）。
        //   ⇒ 默认就启用；`--no-wv-profile` 关掉（回到 SV 自己的 temp 目录）。
        {
            auto args = getCommandLineParameterArray();
            bool usePrivate = true;
            for (auto& a : args) if (a == "--no-wv-profile") usePrivate = false;

            // --wv-args "<浏览器参数>"：透传给 WebView2（诊断用，例如 --disable-gpu）
            for (int i = 0; i + 1 < args.size(); ++i)
                if (args[i] == "--wv-args")
                {
                    ::SetEnvironmentVariableA ("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args[i + 1].toRawUTF8());
                    dbg ("wv-args: " + args[i + 1]);
                }

            if (usePrivate)
            {
                const int pi = args.indexOf ("--wv-profile");
                if (pi >= 0 && pi + 1 < args.size())
                    ::SetEnvironmentVariableA ("WEBVIEW2_USER_DATA_FOLDER",
                                               juce::File (args[pi + 1]).getFullPathName().toRawUTF8());
                else
                    usePrivateWebViewDataFolder();

                char buf[MAX_PATH] {};
                if (::GetEnvironmentVariableA ("WEBVIEW2_USER_DATA_FOLDER", buf, MAX_PATH) > 0)
                {
                    juce::File prof { juce::String (buf) };
                    prof.createDirectory();

                    // ⭐ 首次预热：profile 是新的（没有 EBWebView/Local State）时，
                    //    SV 在同一趟里创建的 webview 起不来 ⇒ 设置页白屏、第二次才好。
                    //    先让 msedgewebview2.exe 把这个 profile 建出来，再交给 SV。
                    const auto t0 = juce::Time::getMillisecondCounterHiRes();
                    const juce::String warmStatus = warmUpWebViewProfile (prof);

                    dbg ("WebView2 profile -> " + prof.getFullPathName()
                         + "  exists=" + juce::String ((int) prof.isDirectory())
                         + "  warm=" + warmStatus
                         + "  total=" + juce::String ((int) (juce::Time::getMillisecondCounterHiRes() - t0)) + "ms");
                }
            }
            else
                dbg ("WebView2 profile -> (SV 自己的 temp 目录)");
        }
       #ifdef _WIN32
        // --svhook：加载观察型 hook DLL（记录 SV 的窗口/模块调用）
        for (auto& a : getCommandLineParameterArray())
            if (a == "--svhook")
            {
                auto dll = juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                              .getSiblingFile ("svhook.dll");
                HMODULE h = ::LoadLibraryW (dll.getFullPathName().toWideCharPointer());
                dbg ("svhook load: " + juce::String ((juce::pointer_sized_int) h));
                if (h != nullptr)
                {
                    g_forceUnhide = (int (*)()) ::GetProcAddress (h, "svdaw_unhide_webviews");
                    dbg ("svhook unhide proc: " + juce::String ((juce::pointer_sized_int) g_forceUnhide));
                }
            }

        // --luahook：挂 SV 的 kernel32!CreateFileW，记录它读 .lua 时的调用栈
        //   用途：定位 SV 的"运行脚本"入口（C 路 S1 的现场取证）
        for (auto& a : getCommandLineParameterArray())
            if (a == "--luahook")
            {
                auto dll = juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                              .getSiblingFile ("luahook.dll");
                HMODULE h = ::LoadLibraryW (dll.getFullPathName().toWideCharPointer());
                dbg ("luahook load: " + juce::String ((juce::pointer_sized_int) h)
                     + " err=" + juce::String ((int) ::GetLastError()));
            }
       #endif
        // --pagedump：启动即加载 VirtualProtect hook（dump SV 解密后的代码页）
        for (auto& a2 : getCommandLineParameterArray())
            if (a2 == "--pagedump")
            {
                auto vd = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getSiblingFile ("ivp.dll");
                HMODULE hv = ::LoadLibraryW (vd.getFullPathName().toWideCharPointer());
                dbg ("vp.dll load: " + juce::String ((juce::pointer_sized_int) hv));
            }
        dbg ("COM apartment at startup: " + describeComApartment());
        ensureStaOnThisThread();
        dbg ("COM apartment after ensureSta: " + describeComApartment());

        window.reset (new MainWindow());
    }
    void shutdown() override                       { window.reset(); }
    void systemRequestedQuit() override            { quit(); }

private:
    std::unique_ptr<MainWindow> window;
};

START_JUCE_APPLICATION (SVDawApplication)
