/*
    AudioToLlm · JUCE 壳（v0.1.0，2026-12-17）
    ------------------------------------------------------------------
    干什么：把音频文件（整首歌 / SV 分轨）选进来 → 写一条"音频请求"文件 → AKDAgent 拿去调
            MCP 工具 `audio_analyze`（GPT-6.3 Astra / Gemini 的原生音频输入）。

    参考 sv-daw-shell（SVDaw，app/CMakeLists.txt 的 JUCE 骨架 / DocumentWindow 写法）。
    这里只做「选文件 + 看信息 + 发请求」——**不播放**、不需要实时渲染。

    接口（文件通道，见 README）：<home>/.dsh-akdagent/audio-requests/req-<ms>.json
      { v:1, at, source:"juce-audio-shell", files:[abs…], labels:[…], question }
    AKDAgent 的 main.js 看这个目录（watchAudioRequests）→ 组装提示词 → session/prompt。
*/

#include <juce_audio_formats/juce_audio_formats.h>
#include <juce_gui_basics/juce_gui_basics.h>
#include <juce_gui_extra/juce_gui_extra.h>

namespace
{
    // C++20 的 u8"…" 是 const char8_t* ⇒ 转回 char* 再给 JUCE 的 UTF-8 解析
    juce::String u8 (const char8_t* s) { return juce::String::fromUTF8 (reinterpret_cast<const char*> (s)); }

    struct AudioEntry
    {
        juce::File file;
        double durationSec = 0.0;
        double sampleRate = 0.0;
        int channels = 0;
        int bits = 0;
    };

    juce::String fmtDuration (double sec)
    {
        const int total = (int) std::round (juce::jmax (0.0, sec));
        return juce::String (total / 60) + ":" + juce::String (total % 60).paddedLeft ('0', 2);
    }

    juce::File requestDir()
    {
        return juce::File::getSpecialLocation (juce::File::userHomeDirectory)
                   .getChildFile (".dsh-akdagent").getChildFile ("audio-requests");
    }

    juce::StringArray allowedExts()
    {
        return { "*.wav", "*.mp3", "*.m4a", "*.mp4", "*.webm", "*.ogg", "*.oga", "*.opus", "*.flac", "*.aac", "*.aif", "*.aiff", "*.pcm" };
    }
}

//==============================================================================
class MainComponent final : public juce::Component
{
public:
    MainComponent()
    {
        title.setText (u8 (u8"音频 → 模型  ·  整首歌 / SV 分轨"), juce::dontSendNotification);
        title.setFont (juce::FontOptions (22.0f, juce::Font::bold));
        addAndMakeVisible (title);

        sub.setText (u8 (u8"选音频文件（可多选 = SV 分轨）→「发送给模型」→ AKDAgent 会调 audio_analyze（GPT-6.3 Astra / Gemini 原生听音频，不转写）。不播放。"),
                     juce::dontSendNotification);
        sub.setColour (juce::Label::textColourId, juce::Colours::grey);
        addAndMakeVisible (sub);

        pickButton.setButtonText (u8 (u8"选择音频文件 / SV 分轨…"));
        pickButton.onClick = [this] { pickFiles(); };
        addAndMakeVisible (pickButton);

        clearButton.setButtonText (u8 (u8"清空"));
        clearButton.onClick = [this] { entries.clear(); updateList(); setStatus ({}); };
        addAndMakeVisible (clearButton);

        sendButton.setButtonText (u8 (u8"发送给模型"));
        sendButton.setEnabled (false);
        sendButton.onClick = [this] { sendRequest(); };
        addAndMakeVisible (sendButton);

        copyButton.setButtonText (u8 (u8"复制给模型的指令"));
        copyButton.setEnabled (false);
        copyButton.onClick = [this] { copyPrompt(); };
        addAndMakeVisible (copyButton);

        questionEditor.setMultiLine (true, true);
        questionEditor.setTextToShowWhenEmpty (u8 (u8"想问模型什么？（留空 = 默认：描述演唱 / 编曲 / 结构）"), juce::Colours::grey);
        addAndMakeVisible (questionEditor);

        status.setColour (juce::Label::textColourId, juce::Colours::darkgrey);
        status.setJustificationType (juce::Justification::topLeft);
        addAndMakeVisible (status);

        setSize (820, 560);
        updateList();
    }

    void resized() override
    {
        auto r = getLocalBounds().reduced (14);
        title.setBounds (r.removeFromTop (30));
        sub.setBounds (r.removeFromTop (24));
        r.removeFromTop (8);
        auto row = r.removeFromTop (30);
        pickButton.setBounds (row.removeFromLeft (260));
        row.removeFromLeft (8);
        clearButton.setBounds (row.removeFromLeft (80));
        row.removeFromLeft (8);
        sendButton.setBounds (row.removeFromLeft (140));
        row.removeFromLeft (8);
        copyButton.setBounds (row.removeFromLeft (160));
        r.removeFromTop (8);
        questionEditor.setBounds (r.removeFromTop (54));
        r.removeFromTop (8);
        status.setBounds (r.removeFromBottom (56));
        auto listArea = r.reduced (0, 4);
        // list is painted in paint(); store its area for hit/graphics
        listBounds = listArea;
    }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (juce::Colour (0xff1e1e1e));

        auto r = listBounds;
        g.setColour (juce::Colour (0xff2a2a2a));
        g.fillRoundedRectangle (r.toFloat(), 6.0f);

        if (entries.empty())
        {
            g.setColour (juce::Colours::grey);
            g.setFont (15.0f);
            g.drawFittedText (u8 (u8"还没选音频文件。点上面的「选择音频文件 / SV 分轨…」（一次选多个 = 分轨：第 1 个是「轨 1」…）"),
                              r.reduced (12), juce::Justification::centred, 2);
            return;
        }

        auto y = r.getY() + 8;
        for (size_t i = 0; i < entries.size(); ++i)
        {
            const auto& e = entries[i];
            if (y + 24 > r.getBottom()) break;

            g.setColour (juce::Colour (0xff9ad0ff));
            g.setFont (15.0f);
            const auto label = entries.size() > 1 ? u8 (u8"轨 ") + juce::String ((int) i + 1) + "  "
                                                  : juce::String();
            g.drawText (label + e.file.getFileName(), r.getX() + 12, y, r.getWidth() - 24, 20, juce::Justification::left, true);

            g.setColour (juce::Colours::grey);
            g.setFont (12.5f);
            g.drawText (fmtDuration (e.durationSec) + "  ·  " + juce::String (e.sampleRate, 0) + " Hz  ·  "
                            + juce::String (e.channels) + " ch  ·  " + juce::String (e.bits) + " bit",
                        r.getX() + 12, y + 19, r.getWidth() - 24, 16, juce::Justification::left, true);
            y += 40;
        }
    }

private:
    void pickFiles()
    {
        chooser = std::make_unique<juce::FileChooser> (u8 (u8"选择音频文件（可多选 = 分轨）"), juce::File{}, allowedExts().joinIntoString (";"));
        chooser->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles
                                  | juce::FileBrowserComponent::canSelectMultipleItems,
                              [this] (const juce::FileChooser& fc)
                              {
                                  for (const auto& f : fc.getResults())
                                      if (f.existsAsFile()) addEntry (f);
                              });
    }

    void addEntry (const juce::File& f)
    {
        for (const auto& e : entries) if (e.file == f) return;   // 去重

        AudioEntry e;
        e.file = f;

        juce::AudioFormatManager fm;
        fm.registerBasicFormats();
        std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (f));
        if (reader != nullptr)
        {
            e.sampleRate = reader->sampleRate;
            e.channels = (int) reader->numChannels;
            e.bits = (int) reader->bitsPerSample;
            e.durationSec = reader->sampleRate > 0 ? (double) reader->lengthInSamples / reader->sampleRate : 0.0;
        }
        entries.push_back (e);
        updateList();
        setStatus ({});
    }

    void updateList()
    {
        sendButton.setEnabled (!entries.empty());
        copyButton.setEnabled (!entries.empty());
        repaint();
    }

    void setStatus (const juce::String& s)
    {
        status.setText (s, juce::dontSendNotification);
    }

    juce::String promptText() const
    {
        juce::String s = u8 (u8"请用 audio_analyze 听这些音频（不要凭文件名猜）：\n");
        for (size_t i = 0; i < entries.size(); ++i)
        {
            s << "- " << (entries.size() > 1 ? u8 (u8"轨 ") + juce::String ((int) i + 1) + " : " : juce::String())
              << entries[i].file.getFullPathName() << "\n";
        }
        const auto q = questionEditor.getText().trim();
        if (q.isNotEmpty()) s << u8 (u8"问题：") << q << "\n";
        return s;
    }

    void copyPrompt()
    {
        juce::SystemClipboard::copyTextToClipboard (promptText());
        setStatus (u8 (u8"已复制给模型的指令（粘到 AKDAgent 聊天框即可）。"));
    }

    void sendRequest()
    {
        if (entries.empty()) return;
        auto dir = requestDir();
        if (! dir.exists()) dir.createDirectory();
        if (! dir.isDirectory())
        {
            setStatus (u8 (u8"建不了目录：") + dir.getFullPathName());
            return;
        }

        auto* o = new juce::DynamicObject();
        o->setProperty ("v", 1);
        o->setProperty ("at", juce::Time::getCurrentTime().toISO8601 (true));
        o->setProperty ("source", "juce-audio-shell");

        juce::Array<juce::var> files, labels;
        for (size_t i = 0; i < entries.size(); ++i)
        {
            files.add (entries[i].file.getFullPathName());
            labels.add (entries.size() > 1 ? u8 (u8"轨 ") + juce::String ((int) i + 1) : entries[i].file.getFileNameWithoutExtension());
        }
        o->setProperty ("files", files);
        o->setProperty ("labels", labels);
        o->setProperty ("question", questionEditor.getText().trim());

        const auto f = dir.getChildFile ("req-" + juce::String (juce::Time::currentTimeMillis()) + ".json");
        if (! f.replaceWithText (juce::JSON::toString (juce::var (o), true)))
        {
            setStatus (u8 (u8"写请求文件失败：") + f.getFullPathName());
            return;
        }

        setStatus (u8 (u8"已发送请求（") + juce::String ((int) entries.size()) + u8 (u8" 条音频）→ ")
                   + f.getFullPathName() + "\n" + u8 (u8"AKDAgent 会自动把它交给模型（调 audio_analyze）。"));
    }

    juce::Label title, sub, status;
    juce::TextButton pickButton, clearButton, sendButton, copyButton;
    juce::TextEditor questionEditor;
    std::unique_ptr<juce::FileChooser> chooser;
    std::vector<AudioEntry> entries;
    juce::Rectangle<int> listBounds;
};

//==============================================================================
class MainWindow final : public juce::DocumentWindow
{
public:
    MainWindow() : juce::DocumentWindow (u8 (u8"音频 → 模型 · AudioToLlm"), juce::Colour (0xff1e1e1e), juce::DocumentWindow::allButtons)
    {
        setUsingNativeTitleBar (true);
        setContentOwned (new MainComponent(), true);
        setResizable (true, true);
        centreWithSize (getWidth(), getHeight());
        setVisible (true);
    }

    void closeButtonPressed() override { juce::JUCEApplication::getInstance()->systemRequestedQuit(); }

private:
    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MainWindow)
};

class AudioToLlmApplication final : public juce::JUCEApplication
{
public:
    const juce::String getApplicationName() override { return "AudioToLlm"; }
    const juce::String getApplicationVersion() override { return "0.1.0"; }
    bool moreThanOneInstanceAllowed() override { return true; }

    void initialise (const juce::String&) override { mainWindow = std::make_unique<MainWindow>(); }
    void shutdown() override { mainWindow = nullptr; }
    void systemRequestedQuit() override { quit(); }

private:
    std::unique_ptr<MainWindow> mainWindow;
};

START_JUCE_APPLICATION (AudioToLlmApplication)
