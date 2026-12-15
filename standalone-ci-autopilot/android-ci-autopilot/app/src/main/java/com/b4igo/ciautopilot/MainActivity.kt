package com.b4igo.ciautopilot

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    private lateinit var setupLayout: LinearLayout
    private lateinit var webLayout: LinearLayout
    private lateinit var urlInput: EditText
    private lateinit var tokenInput: EditText
    private lateinit var statusText: TextView
    private lateinit var connectBtn: Button
    private lateinit var webErrorBanner: TextView
    private lateinit var webView: WebView

    private val prefs by lazy { getSharedPreferences("ci_autopilot_prefs", Context.MODE_PRIVATE) }

    inner class NativeAndroidBridge {
        @JavascriptInterface
        fun showDecisionPopup(id: String, title: String, message: String) {
            runOnUiThread {
                AlertDialog.Builder(this@MainActivity)
                    .setTitle(title)
                    .setMessage(message)
                    .setCancelable(false)
                    .setPositiveButton("YES (Approve)") { _, _ ->
                        sendDecisionResult(id, "yes")
                    }
                    .setNegativeButton("NO (Reject)") { _, _ ->
                        sendDecisionResult(id, "no")
                    }
                    .show()
            }
        }
    }

    private fun sendDecisionResult(id: String, choice: String) {
        val js = "window.onAndroidDecisionResult && window.onAndroidDecisionResult(${JSONObject.quote(id)}, ${JSONObject.quote(choice)});"
        webView.evaluateJavascript(js, null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        setupLayout = findViewById(R.id.setupLayout)
        webLayout = findViewById(R.id.webLayout)
        urlInput = findViewById(R.id.urlInput)
        tokenInput = findViewById(R.id.tokenInput)
        statusText = findViewById(R.id.statusText)
        connectBtn = findViewById(R.id.connectBtn)
        webErrorBanner = findViewById(R.id.webErrorBanner)
        webView = findViewById(R.id.webView)

        webView.setBackgroundColor(Color.parseColor("#0b0f19"))
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        webView.settings.cacheMode = WebSettings.LOAD_NO_CACHE

        val cookieMgr = CookieManager.getInstance()
        cookieMgr.setAcceptCookie(true)
        cookieMgr.setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(NativeAndroidBridge(), "AndroidBridge")
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return false
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) {
                    showWebError("Connection error (${error.errorCode}): ${error.description}")
                }
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse,
            ) {
                if (request.isForMainFrame && errorResponse.statusCode >= 400) {
                    showWebError("HTTP ${errorResponse.statusCode}: ${errorResponse.reasonPhrase}")
                }
            }
        }

        connectBtn.setOnClickListener { connectFromInputs() }
        findViewById<Button>(R.id.reloadBtn).setOnClickListener {
            webErrorBanner.visibility = View.GONE
            webView.reload()
        }
        findViewById<Button>(R.id.disconnectBtn).setOnClickListener {
            webLayout.visibility = View.GONE
            setupLayout.visibility = View.VISIBLE
            statusText.visibility = View.GONE
        }

        val savedUrl = prefs.getString("server_url", "") ?: ""
        val savedToken = prefs.getString("pair_token", "") ?: ""
        urlInput.setText(savedUrl)
        tokenInput.setText(savedToken)

        if (savedUrl.startsWith("http") && savedToken.isNotBlank()) {
            verifyAndLoad(savedUrl, savedToken)
        }
    }

    private fun showStatusError(msg: String) {
        statusText.text = msg
        statusText.visibility = View.VISIBLE
        connectBtn.isEnabled = true
        connectBtn.text = getString(R.string.btn_connect)
    }

    private fun showWebError(msg: String) {
        webErrorBanner.text = "$msg — Tap Switch Host to update URL/Token."
        webErrorBanner.visibility = View.VISIBLE
    }

    private fun normalizeBaseUrl(rawInput: String): Pair<String, String?> {
        var normalized = rawInput.trim()
        if (!normalized.startsWith("http://", ignoreCase = true) &&
            !normalized.startsWith("https://", ignoreCase = true)
        ) {
            val scheme = if (normalized.contains("trycloudflare.com", ignoreCase = true)) "https" else "http"
            normalized = "$scheme://$normalized"
        }
        val parsed = Uri.parse(normalized)
        val urlToken = parsed.getQueryParameter("token")
        val scheme = parsed.scheme ?: "https"
        val authority = parsed.authority ?: throw IllegalArgumentException("Invalid Server URL")
        return "$scheme://$authority" to urlToken
    }

    private fun connectFromInputs() {
        val rawInput = urlInput.text.toString().trim()
        var token = tokenInput.text.toString().trim()
        if (rawInput.isBlank()) {
            showStatusError("Paste the Pairing URL or HTTPS Tunnel URL from the Desktop App.")
            return
        }

        val (baseUrl, urlToken) = try {
            normalizeBaseUrl(rawInput)
        } catch (e: Exception) {
            showStatusError("Invalid URL format. Paste the full https://... URL from Desktop.")
            return
        }

        if (!urlToken.isNullOrBlank()) {
            token = urlToken
            tokenInput.setText(token)
        }
        if (token.isBlank()) {
            showStatusError("Enter the Pair Token from the Desktop App.")
            return
        }

        urlInput.setText(baseUrl)
        verifyAndLoad(baseUrl, token)
    }

    private fun verifyAndLoad(baseUrl: String, token: String) {
        statusText.setTextColor(Color.parseColor("#93c5fd"))
        statusText.text = "Testing connection to $baseUrl ..."
        statusText.visibility = View.VISIBLE
        connectBtn.isEnabled = false
        connectBtn.text = "Connecting..."

        thread {
            try {
                val url = URL("${baseUrl.trimEnd('/')}/api/health")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 7000
                    readTimeout = 7000
                    requestMethod = "GET"
                    setRequestProperty("X-Pair-Token", token)
                }
                val code = conn.responseCode
                conn.disconnect()

                runOnUiThread {
                    if (code == 200) {
                        prefs.edit()
                            .putString("server_url", baseUrl)
                            .putString("pair_token", token)
                            .apply()
                        statusText.visibility = View.GONE
                        connectBtn.isEnabled = true
                        connectBtn.text = getString(R.string.btn_connect)
                        webErrorBanner.visibility = View.GONE
                        setupLayout.visibility = View.GONE
                        webLayout.visibility = View.VISIBLE
                        val target = "${baseUrl.trimEnd('/')}/mobile?token=${Uri.encode(token)}"
                        webView.loadUrl(target)
                    } else if (code == 401) {
                        statusText.setTextColor(Color.parseColor("#f87171"))
                        showStatusError("Invalid Pair Token (HTTP 401). Copy the token from Desktop → Android App tab.")
                    } else {
                        statusText.setTextColor(Color.parseColor("#f87171"))
                        showStatusError("Server returned HTTP $code.")
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    statusText.setTextColor(Color.parseColor("#f87171"))
                    showStatusError("Cannot reach $baseUrl: ${e.message}. Use the HTTPS Tunnel URL from Desktop.")
                }
            }
        }
    }
}
