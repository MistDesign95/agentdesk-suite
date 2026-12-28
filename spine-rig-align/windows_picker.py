"""Use the native Windows file picker from the command-line launcher."""

import ctypes
from ctypes import wintypes as w
from pathlib import Path


class OpenFileName(ctypes.Structure):
    _fields_ = [
        ("lStructSize", w.DWORD), ("hwndOwner", w.HWND), ("hInstance", w.HINSTANCE),
        ("lpstrFilter", w.LPCWSTR), ("lpstrCustomFilter", w.LPWSTR), ("nMaxCustFilter", w.DWORD),
        ("nFilterIndex", w.DWORD), ("lpstrFile", w.LPWSTR), ("nMaxFile", w.DWORD),
        ("lpstrFileTitle", w.LPWSTR), ("nMaxFileTitle", w.DWORD), ("lpstrInitialDir", w.LPCWSTR),
        ("lpstrTitle", w.LPCWSTR), ("Flags", w.DWORD), ("nFileOffset", w.WORD),
        ("nFileExtension", w.WORD), ("lpstrDefExt", w.LPCWSTR), ("lCustData", w.LPARAM),
        ("lpfnHook", ctypes.c_void_p), ("lpTemplateName", w.LPCWSTR), ("pvReserved", ctypes.c_void_p),
        ("dwReserved", w.DWORD), ("FlagsEx", w.DWORD),
    ]


def choose_file(title, filters, initial_dir=None):
    dialog = ctypes.WinDLL("comdlg32")
    get_filename = dialog.GetOpenFileNameW
    get_filename.argtypes = (ctypes.POINTER(OpenFileName),)
    get_filename.restype = w.BOOL
    dialog.CommDlgExtendedError.restype = w.DWORD

    filename = ctypes.create_unicode_buffer(32768)
    patterns = ctypes.create_unicode_buffer("\0".join(part for entry in filters for part in entry) + "\0\0")
    options = OpenFileName(
        lStructSize=ctypes.sizeof(OpenFileName), lpstrFilter=ctypes.cast(patterns, w.LPCWSTR),
        nFilterIndex=1, lpstrFile=ctypes.cast(filename, w.LPWSTR), nMaxFile=len(filename),
        lpstrInitialDir=str(initial_dir) if initial_dir else None, lpstrTitle=title,
        # EXPLORER | FILEMUSTEXIST | PATHMUSTEXIST | NOCHANGEDIR
        Flags=0x00080000 | 0x00001000 | 0x00000800 | 0x00000008,
    )
    if get_filename(ctypes.byref(options)):
        return Path(filename.value)
    error = dialog.CommDlgExtendedError()
    if error:
        raise OSError(f"Windows 文件选择器无法打开（0x{error:04x}）")
    return None


def display_error(text):
    message_box = ctypes.WinDLL("user32").MessageBoxW
    message_box.argtypes = (w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT)
    message_box(None, text, "Spine 绑定校准", 0x10)
