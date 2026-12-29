"""截图文字识别：RapidOCR（离线运行，中文效果好；安装：pip install rapidocr-onnxruntime）。

返回统一格式：{"engine", "width", "height", "boxes": [{"t": 文字, "x","y","w","h": 0~1 相对坐标, "c": 置信度}]}
"""
import os
import threading

WIN_THREADS = 2   # Windows 上最多用几个线程：默认会开满所有核心还一直空转，2026-12-13 实测识别一次要 15~24 秒，游戏掉到 19 帧；2026-12-28 游戏在前台时再降到 2 线程，给游戏留 CPU
_lock = threading.Lock()
_engine = None


class RapidEngine:
    name = "RapidOCR"

    def __init__(self):
        from rapidocr_onnxruntime import RapidOCR
        import numpy as np
        import cv2
        self._np, self._cv2 = np, cv2
        if os.name != "nt":
            self._ocr = RapidOCR()
            return
        from rapidocr_onnxruntime.utils import infer_engine
        cls = infer_engine.OrtInferSession
        make = cls._init_sess_opts

        def no_spin(config):   # 线程没活干时睡觉，不要空转占着 CPU
            opt = make(config)
            opt.add_session_config_entry("session.intra_op.allow_spinning", "0")
            return opt
        cls._init_sess_opts = staticmethod(no_spin)
        n = min(WIN_THREADS, os.cpu_count() or 1)
        cv2.setNumThreads(n)   # 散件图标匹配也用它，一起限制
        self._ocr = RapidOCR(intra_op_num_threads=n)

    def recognize(self, data: bytes):
        img = self._cv2.imdecode(self._np.frombuffer(data, self._np.uint8), self._cv2.IMREAD_COLOR)
        if img is None:
            raise ValueError("图片无法解码")
        h, w = img.shape[:2]
        result, _ = self._ocr(img)
        boxes = []
        for pts, text, score in result or []:
            xs = [p[0] for p in pts]
            ys = [p[1] for p in pts]
            x0, y0 = min(xs), min(ys)
            boxes.append({"t": text, "x": x0 / w, "y": y0 / h,
                          "w": (max(xs) - x0) / w, "h": (max(ys) - y0) / h, "c": round(float(score), 3)})
        return {"engine": self.name, "width": w, "height": h, "boxes": boxes}

    def read_lines(self, crops):
        """已经裁好的单行文字，直接读，不用先找文字在哪。返回 [(文字, 置信度)]。"""
        rec, short = self._ocr.text_rec, [i for i, c in enumerate(crops) if c.shape[1] <= 3.4 * c.shape[0]]
        out, full = [("", 0.0)] * len(crops), rec.rec_image_shape
        for ids, width in ((short, 168), ([i for i in range(len(crops)) if i not in set(short)], full[2])):   # 数字这类短的用窄图，快一倍
            if ids:
                rec.rec_image_shape = [full[0], full[1], width]
                try:
                    for i, r in zip(ids, rec([crops[i] for i in ids])[0]):
                        out[i] = (r[0], float(r[1]))
                finally:
                    rec.rec_image_shape = full
        return out


def get_engine():
    global _engine
    with _lock:
        if _engine is None:
            try:
                _engine = RapidEngine()
            except Exception as ex:
                raise RuntimeError("文字识别引擎不可用，请运行：pip install -r requirements.txt（%s）" % ex)
        return _engine


def recognize(data: bytes):
    eng = get_engine()
    with _lock:  # 识别引擎不保证线程安全，串行执行
        return eng.recognize(data)


def read_lines(crops):
    eng = get_engine()
    with _lock:
        return eng.read_lines(crops)
