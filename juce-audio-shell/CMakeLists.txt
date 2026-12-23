cmake_minimum_required(VERSION 3.22)
project(AudioToLlm VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# 参考 SVDaw（sv-daw-shell/app/CMakeLists.txt）：复用同一份本地 JUCE，不再 FetchContent。
set(JUCE_DIR "C:/Users/wujichao/Documents/SVMultiCollab/host/build/_deps/juce-src")
if(NOT EXISTS "${JUCE_DIR}/CMakeLists.txt")
  message(FATAL_ERROR "找不到本地 JUCE: ${JUCE_DIR}")
endif()
add_subdirectory("${JUCE_DIR}" JUCE)

juce_add_gui_app(AudioToLlm
  PRODUCT_NAME "AudioToLlm"
  COMPANY_NAME "AKDAgent"
  VERSION "0.1.0"
)

target_sources(AudioToLlm PRIVATE Source/Main.cpp)

target_compile_definitions(AudioToLlm PRIVATE
  JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:AudioToLlm,JUCE_PRODUCT_NAME>"
  JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:AudioToLlm,JUCE_VERSION>"
  JUCE_WEB_BROWSER=0
  JUCE_USE_CURL=0
  JUCE_DISPLAY_SPLASH_SCREEN=0
  JUCE_REPORT_APP_USAGE=0
  JUCE_MODAL_LOOPS_PERMITTED=1
)

target_compile_options(AudioToLlm PRIVATE /utf-8)

target_link_libraries(AudioToLlm
  PRIVATE
    juce::juce_audio_formats
    juce::juce_gui_basics
    juce::juce_gui_extra
  PUBLIC
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
)
