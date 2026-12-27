cmake_minimum_required(VERSION 3.22)
project(SVDaw VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# 复用仓库里已经拉下来的 JUCE，避免再 FetchContent 一遍
set(JUCE_DIR "C:/Users/wujichao/Documents/SVMultiCollab/host/build/_deps/juce-src")
if(NOT EXISTS "${JUCE_DIR}/CMakeLists.txt")
  message(FATAL_ERROR "找不到本地 JUCE: ${JUCE_DIR}")
endif()
add_compile_definitions(SVDAW_VST3_HOST_TRACE=1)
add_subdirectory("${JUCE_DIR}" JUCE)

juce_add_gui_app(SVDaw
  PRODUCT_NAME "SVDaw"
  COMPANY_NAME "dsh"
  VERSION "0.1.0"
)

target_compile_definitions(SVDaw PRIVATE
  JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:SVDaw,JUCE_PRODUCT_NAME>"
  JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:SVDaw,JUCE_VERSION>"
  JUCE_WEB_BROWSER=1
    JUCE_USE_WIN_WEBVIEW2=1
  JUCE_USE_CURL=0
  JUCE_PLUGINHOST_VST3=1
  JUCE_PLUGINHOST_VST=0
  JUCE_PLUGINHOST_AU=0
  JUCE_PLUGINHOST_LV2=0
  JUCE_DISPLAY_SPLASH_SCREEN=0
  JUCE_REPORT_APP_USAGE=0
  JUCE_MODAL_LOOPS_PERMITTED=1
)

# WebView2 渲染：关掉 JUCE 的 Direct2D 渲染器，改走 GDI（子 HWND 在 D3D 上可能被盖住）
# ⚠️ 不要用 /MANIFESTINPUT 塞自定义 manifest —— 2026-11-14 试过，exe 报 "并行配置不正确"(SxS) 起不来。
target_compile_definitions(SVDaw PRIVATE JUCE_DIRECT2D=1 SVDAW_VST3_HOST_TRACE=1)

# ⚠️ 源码是 UTF-8（含中文 UI 文本）⇒ MSVC 必须加 /utf-8，否则中文会被按 GBK 读成乱码/语法错
target_compile_options(SVDaw PRIVATE /utf-8)

target_include_directories(SVDaw PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webview2/include")
target_sources(SVDaw PRIVATE Source/Main.cpp)

target_link_libraries(SVDaw PRIVATE
  juce::juce_core
  juce::juce_events
  juce::juce_data_structures
  juce::juce_graphics
  juce::juce_gui_basics
  juce::juce_audio_basics
  juce::juce_audio_processors
  juce::juce_audio_devices
  juce::juce_audio_utils
  juce::juce_recommended_config_flags
)
