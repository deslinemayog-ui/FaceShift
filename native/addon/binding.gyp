{
  "targets": [
    {
      "target_name": "frame_bridge",
      "sources": ["frame_bridge.mm"],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
      "conditions": [
        ["OS=='mac'", {
          "xcode_settings": {
            "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
            "CLANG_ENABLE_OBJC_ARC": "YES",
            "MACOSX_DEPLOYMENT_TARGET": "13.0",
            "OTHER_CFLAGS": ["-ObjC++"]
          },
          "libraries": [
            "-framework Accelerate",
            "-framework AppKit",
            "-framework CoreMedia",
            "-framework CoreMediaIO",
            "-framework CoreVideo",
            "-framework Foundation",
            "-framework IOSurface",
            "-framework SystemExtensions"
          ]
        }],
        ["OS=='win'", {
          "sources": ["frame_bridge_win.cpp"],
          "libraries": [
            "-lmf.lib",
            "-lmfplat.lib",
            "-lmfuuid.lib",
            "-lole32.lib"
          ]
        }]
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ]
    }
  ]
}

