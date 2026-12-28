```json
{
 "after-archive": {
  "at": "2026-12-28T18:54:47.129Z",
  "unzip": {
   "filebox": 0.7347000000029802,
   "files": 600,
   "native": 0.7820013000018662
  },
  "untarxz": {
   "filebox": 1.3825,
   "files": 300,
   "native": 1.3071469999995315
  },
  "zip": {
   "filebox": 1.0597000000029801,
   "fileboxMB": 32.07,
   "native": 1.1569285000005038,
   "nativeMB": 32.2
  }
 },
 "after-hwp": {
  "at": "2026-12-28T18:00:42.413Z",
  "public": {
   "plain.hwp": {
    "tag": "plain.hwp",
    "isPriv": false,
    "filebox": 0.5898999999985098,
    "hangul": 1.4549723000091035,
    "pagesRef": 1,
    "pagesFb": 1,
    "ssim": 0.9931692053119279,
    "ssimMin": 0.9931692053119279,
    "textRatio": 1
   },
   "plain.hwpx": {
    "tag": "plain.hwpx",
    "isPriv": false,
    "filebox": 0.08670000000298023,
    "hangul": 1.6697644999949262,
    "pagesRef": 1,
    "pagesFb": 1,
    "ssim": 0.9931692053119279,
    "ssimMin": 0.9931692053119279,
    "textRatio": 1
   },
   "dist.hwp": {
    "tag": "dist.hwp",
    "isPriv": false,
    "error": "hangul: metrics.py hwp-ref: \r\n  File \"C:\\dev\\projects\\filebox\\bench\\metrics.py\", line 96"
   }
  },
  "private": {
   "docs": 25,
   "ok": 23,
   "failed": 2,
   "meanSsim": 0.8058,
   "pagesMatch": 12,
   "meanTextRatio": 0.9816,
   "fileboxSecondsMean": 1.8684,
   "hangulSecondsMean": 1.9385
  }
 },
 "after-images": {
  "at": "2026-12-28T18:18:06.234Z",
  "photos": 24,
  "filebox": 3.0509000000059605,
  "fileboxMB": 3.38,
  "native": 4.010420499995234,
  "nativeMB": 4.07
 },
 "after-ocr": {
  "at": "2026-12-28T19:27:41.622Z",
  "coldStart": 3.46329999999702,
  "kinds": {
   "clean": 0.0008,
   "lowres": 0.0013,
   "blur": 0.0018,
   "noise": 0.0013,
   "skew": 0.0022,
   "photo": 0.0092,
   "en-clean": 0,
   "en-photo": 0.0034,
   "mix-clean": 0.0116,
   "mix-photo": 0.0202
  },
  "secondsPerPage": 1.92,
  "cerAll": 0.0052
 },
 "after-pdf": {
  "at": "2026-12-28T16:26:58.331Z",
  "sourceMB": 66.09,
  "pages": 12,
  "fb_8MB": {
   "seconds": 5.81710000000149,
   "MB": 2.76,
   "textKept": 1,
   "ssim": 0.9954
  },
  "fb_3MB": {
   "seconds": 4.83260000000149,
   "MB": 2.76,
   "textKept": 1,
   "ssim": 0.9954
  },
  "pymupdf_150dpi": {
   "seconds": 6.496674800000619,
   "MB": 3.79,
   "textKept": 1,
   "ssim": 0.9963
  },
  "pymupdf_96dpi": {
   "seconds": 4.497808600004646,
   "MB": 1.66,
   "textKept": 1,
   "ssim": 0.9947
  }
 },
 "after-video": {
  "at": "2026-12-28T17:28:23.684Z",
  "coldStart": 0.2732000000029802,
  "durationS": 30,
  "to720": {
   "filebox": 8.98239999999851,
   "fileboxMB": 9.6,
   "fileboxSsim": 0.966344,
   "native": 2.1359802,
   "nativeMB": 4.64,
   "nativeSsim": 0.991914
  },
  "to720high": {
   "filebox": 40.27660000000149,
   "fileboxMB": 7.83,
   "fileboxSsim": 0.994906
  },
  "mp3": {
   "filebox": 0.28520000000298024,
   "native": 0.15629409999999916
  },
  "gif": {
   "filebox": 2.9087999999970195,
   "fileboxMB": 0.68,
   "native": 0.574142700000004
  }
 },
 "before-archive": {
  "at": "2026-12-28T16:15:57.008Z",
  "unzip": {
   "filebox": 9.31069999999553,
   "files": 600,
   "native": 0.7769461999996565
  },
  "untarxz": {
   "filebox": 42.16839999999851,
   "files": 300,
   "native": 1.4312410999991698
  },
  "zip": {
   "filebox": 2.7703000000044704,
   "fileboxMB": 32.07,
   "native": 1.193803400004981,
   "nativeMB": 32.2
  }
 },
 "before-hwp": {
  "at": "2026-12-28T16:27:17.495Z",
  "public": {
   "plain.hwp": {
    "tag": "plain.hwp",
    "isPriv": false,
    "filebox": 2.198,
    "hangul": 8.627268700001878,
    "pagesRef": 1,
    "pagesFb": 1,
    "ssim": 0.9614467711082254,
    "ssimMin": 0.9614467711082254,
    "textRatio": 1
   },
   "plain.hwpx": {
    "tag": "plain.hwpx",
    "isPriv": false,
    "filebox": 0.08789999999850988,
    "hangul": 4.711893300001975,
    "pagesRef": 1,
    "pagesFb": 1,
    "ssim": 0.9614467711082254,
    "ssimMin": 0.9614467711082254,
    "textRatio": 1
   },
   "dist.hwp": {
    "tag": "dist.hwp",
    "isPriv": false,
    "error": "hangul: metrics.py hwp-ref: \r\n  File \"C:\\dev\\projects\\filebox\\bench\\metrics.py\", line 96"
   }
  },
  "private": {
   "docs": 25,
   "ok": 23,
   "failed": 2,
   "meanSsim": 0.6139,
   "pagesMatch": 0,
   "meanTextRatio": 1.0331,
   "fileboxSecondsMean": 0.629,
   "hangulSecondsMean": 12.5469
  }
 },
 "before-images": {
  "at": "2026-12-28T16:16:07.579Z",
  "photos": 24,
  "filebox": 5.15770000000298,
  "fileboxMB": 3.38,
  "native": 4.050921299996844,
  "nativeMB": 4.07
 },
 "before-ocr": {
  "at": "2026-12-28T16:18:03.549Z",
  "coldStart": 3.35529999999702,
  "kinds": {
   "clean": 0.0127,
   "lowres": 0.0083,
   "blur": 0.0088,
   "noise": 0.0114,
   "skew": 0.0035,
   "photo": 0.0197
  },
  "secondsPerPage": 2.43,
  "cerAll": 0.0107
 },
 "before-pdf": {
  "at": "2026-12-28T16:16:58.237Z",
  "sourceMB": 66.09,
  "pages": 12,
  "fb_8MB": {
   "seconds": 2.0363000000044704,
   "MB": 1.59,
   "textKept": 0,
   "ssim": 0.9701
  },
  "fb_3MB": {
   "seconds": 2.2386000000014903,
   "MB": 1.59,
   "textKept": 0,
   "ssim": 0.9701
  },
  "pymupdf_150dpi": {
   "seconds": 5.15332330000092,
   "MB": 3.79,
   "textKept": 1,
   "ssim": 0.9963
  },
  "pymupdf_96dpi": {
   "seconds": 3.9948510999965947,
   "MB": 1.66,
   "textKept": 1,
   "ssim": 0.9947
  }
 },
 "before-video": {
  "at": "2026-12-28T17:23:25.995Z",
  "coldStart": 0.4561000000014901,
  "durationS": 30,
  "to720": {
   "filebox": 43.85690000000596,
   "fileboxMB": 4.31,
   "fileboxSsim": 0.991904,
   "native": 2.1441099000000032,
   "nativeMB": 4.64,
   "nativeSsim": 0.991914
  },
  "mp3": {
   "filebox": 0.3318999999985099,
   "native": 0.16505400000000373
  },
  "gif": {
   "filebox": 3.012,
   "fileboxMB": 0.68,
   "native": 0.5309061000000002
  }
 },
 "final-archive": {
  "at": "2026-12-28T22:11:38.604Z",
  "unzip": {
   "filebox": 0.7146850000023842,
   "files": 600,
   "native": 0.7019941000035033
  },
  "untarxz": {
   "filebox": 1.6202249999940395,
   "files": 300,
   "native": 1.345559699999285
  },
  "zip": {
   "filebox": 0.6015399999916553,
   "fileboxMB": 32.07,
   "native": 1.0836254000023473,
   "nativeMB": 32.2
  },
  "targz": {
   "filebox": 0.8675100000053644,
   "fileboxMB": 31.98,
   "native": 1.1288901000079932,
   "nativeMB": 32.11
  },
  "tarxz": {
   "filebox": 19.524665000006557,
   "fileboxMB": 30.68,
   "native": 22.75190429999202,
   "nativeMB": 30.64
  },
  "sevenz": {
   "filebox": 22.352965000003575,
   "fileboxMB": 30.61,
   "native": 22.75190429999202,
   "nativeMB": 30.64
  }
 },
 "final-images": {
  "at": "2026-12-28T22:14:59.266Z",
  "photos": 24,
  "filebox": 2.9421499999910594,
  "fileboxMB": 3.38,
  "native": 3.902742099991883,
  "nativeMB": 4.07
 },
 "final-ocr": {
  "at": "2026-12-28T22:16:07.193Z",
  "coldStart": 3.5163599999994037,
  "kinds": {
   "clean": 0.0008,
   "lowres": 0.0013,
   "blur": 0.0018,
   "noise": 0.0013,
   "skew": 0.0022,
   "photo": 0.0092,
   "en-clean": 0,
   "en-photo": 0.0034,
   "mix-clean": 0.0116,
   "mix-photo": 0.0202
  },
  "secondsPerPage": 1.96,
  "cerAll": 0.0052
 },
 "final-pdf": {
  "at": "2026-12-28T22:13:44.421Z",
  "sourceMB": 66.09,
  "pages": 12,
  "fb_8MB": {
   "seconds": 3.772645000010729,
   "MB": 2.76,
   "textKept": 1,
   "ssim": 0.9954
  },
  "fb_3MB": {
   "seconds": 3.7351749999970196,
   "MB": 2.76,
   "textKept": 1,
   "ssim": 0.9954
  },
  "pymupdf_150dpi": {
   "seconds": 4.52633710000373,
   "MB": 3.79,
   "textKept": 1,
   "ssim": 0.9963
  },
  "pymupdf_96dpi": {
   "seconds": 3.1941264000051888,
   "MB": 1.66,
   "textKept": 1,
   "ssim": 0.9947
  }
 },
 "final-video": {
  "at": "2026-12-28T22:14:51.041Z",
  "coldStart": 0.3702250000089407,
  "durationS": 30,
  "to720": {
   "filebox": 9.007855000004172,
   "fileboxMB": 9.6,
   "fileboxSsim": 0.966344,
   "native": 2.2310332999999956,
   "nativeMB": 4.64,
   "nativeSsim": 0.991914
  },
  "to720high": {
   "filebox": 43.79944999998808,
   "fileboxMB": 7.83,
   "fileboxSsim": 0.994906
  },
  "mp3": {
   "filebox": 0.3143299999982119,
   "native": 0.16122950000000127
  },
  "gif": {
   "filebox": 2.977875,
   "fileboxMB": 0.68,
   "native": 0.6004289999999892
  }
 },
 "v11-archive": {
  "at": "2026-12-28T20:59:19.404Z",
  "unzip": {
   "filebox": 0.7234149999916554,
   "files": 600,
   "native": 0.7277888999960851
  },
  "untarxz": {
   "filebox": 1.628344999998808,
   "files": 300,
   "native": 1.3932373999996344
  },
  "zip": {
   "filebox": 1.8262099999934436,
   "fileboxMB": 32.07,
   "native": 1.139422399995965,
   "nativeMB": 32.2
  },
  "targz": {
   "filebox": 0.8662349999994039,
   "fileboxMB": 31.98,
   "native": 1.043286399988574,
   "nativeMB": 32.11
  },
  "tarxz": {
   "filebox": 19.25005500000715,
   "fileboxMB": 30.68,
   "native": 23.726153199997498,
   "nativeMB": 30.64
  },
  "sevenz": {
   "filebox": 21.807665000006555,
   "fileboxMB": 30.61,
   "native": 23.726153199997498,
   "nativeMB": 30.64
  }
 },
 "v11-bgremove": {
  "at": "2026-12-28T22:06:01.729Z",
  "n": 38,
  "iou": {
   "dis": 0.8921,
   "ppm": 0.9891
  },
  "gpuSeconds": 1.71,
  "cpuSeconds": [
   {
    "subject": "object",
    "s": 10.14
   },
   {
    "subject": "person",
    "s": 3.06
   }
  ],
  "native": {
   "ppm": 0.9893,
   "dis": 0.8925,
   "seconds": 2.98,
   "n": 38
  }
 }
}
```
