package com.okine.shizhijian

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import kotlin.concurrent.thread

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var lastBackAt = 0L
  @Volatile private var pendingOpenFileJson: String? = null

  companion object {
    private const val MAX_EXTERNAL_MD_BYTES = 5 * 1024 * 1024
  }

  /* 给页面用的小桥：权限跳转、系统版本、外部 Markdown 打开参数传递。 */
  inner class Bridge {
    @JavascriptInterface
    fun sdkInt(): Int = Build.VERSION.SDK_INT

    @JavascriptInterface
    fun takePendingOpenFile(): String {
      val json = pendingOpenFileJson
      pendingOpenFileJson = null
      return json ?: ""
    }

    @JavascriptInterface
    fun requestAllFilesAccess() {
      runOnUiThread {
        try {
          startActivity(
            Intent(
              Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
              Uri.parse("package:$packageName")
            )
          )
        } catch (e: Exception) {
          try {
            startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
          } catch (_: Exception) {
            Toast.makeText(this@MainActivity, "请到系统设置里手动授予「所有文件访问」", Toast.LENGTH_LONG).show()
          }
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    handleViewIntent(intent)

    /* 系统栏（含输入法）高度 → android.R.id.content 的内边距。
       挂在 WebView 上不行：wry 的 WebView 不在 insets 分发链路上，
       监听器不会被调用；content 是 decorView 的直接子节点，一定会收到。 */
    val content: View? = findViewById(android.R.id.content)
    if (content != null) {
      ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
        val bars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
        )
        v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
        WindowInsetsCompat.CONSUMED
      }
      ViewCompat.requestApplyInsets(content)
    }

    ViewCompat.getWindowInsetsController(window.decorView)?.let {
      it.isAppearanceLightStatusBars = true
      it.isAppearanceLightNavigationBars = true
    }

    /* 硬件返回键 = Esc；没有可关的层时「再按一次退出」。 */
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = webView
        if (wv == null) { finish(); return }
        wv.evaluateJavascript("window.__shBack ? window.__shBack() : 'none'") { res ->
          val r = res?.trim()?.trim('"') ?: "none"
          if (r == "handled") return@evaluateJavascript
          val now = System.currentTimeMillis()
          if (now - lastBackAt <= 2000L) { finish(); return@evaluateJavascript }
          lastBackAt = now
          val msg = if (r == "draft") "有草稿未保存，再按一次返回退出" else "再按一次返回退出"
          Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
        }
      }
    })
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleViewIntent(intent)
  }

  private fun resolveDisplayName(uri: Uri): String {
    try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) {
          val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (idx >= 0) {
            val n = c.getString(idx)
            if (!n.isNullOrBlank()) return n
          }
        }
      }
    } catch (_: Exception) {}
    return uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "未命名.md"
  }

  private fun handleViewIntent(intent: Intent?) {
    if (intent == null || intent.action != Intent.ACTION_VIEW) return
    val uri = intent.data ?: return
    thread(name = "szj-read-external-md") {
      try {
        val name = resolveDisplayName(uri)
        val baos = ByteArrayOutputStream()
        var truncated = false
        var totalRead = 0L
        contentResolver.openInputStream(uri)?.use { input ->
          val buf = ByteArray(16 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            val rem = MAX_EXTERNAL_MD_BYTES - baos.size()
            if (rem > 0) {
              val take = if (n > rem) rem else n
              baos.write(buf, 0, take)
              if (n > rem) {
                truncated = true
                totalRead += n
                break
              }
            } else {
              truncated = true
              totalRead += n
              break
            }
            totalRead += n
          }
        } ?: run {
          runOnUiThread {
            Toast.makeText(this@MainActivity, "无法读取该 Markdown 文件", Toast.LENGTH_SHORT).show()
          }
          return@thread
        }

        val text = String(baos.toByteArray(), Charsets.UTF_8)
        val payload = JSONObject().apply {
          put("name", name)
          put("path", uri.toString())
          put("text", text)
          put("truncated", truncated)
          put("bytes", totalRead)
        }.toString()

        pendingOpenFileJson = payload
        runOnUiThread {
          webView?.evaluateJavascript(
            "window.__shOpenExternalFile && window.__shOpenExternalFile()",
            null
          )
        }
      } catch (e: Exception) {
        runOnUiThread {
          Toast.makeText(
            this@MainActivity,
            "打开文件失败：" + (e.message ?: "未知错误"),
            Toast.LENGTH_SHORT
          ).show()
        }
      }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    webView.addJavascriptInterface(Bridge(), "ShizhijianAndroid")
    if (pendingOpenFileJson != null) {
      webView.postDelayed({
        webView.evaluateJavascript(
          "window.__shOpenExternalFile && window.__shOpenExternalFile()",
          null
        )
      }, 300)
    }
  }
}