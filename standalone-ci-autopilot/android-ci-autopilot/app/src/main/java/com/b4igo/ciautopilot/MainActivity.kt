package com.b4igo.ciautopilot

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var setupLayout: LinearLayout
    private lateinit var webLayout: LinearLayout
    private lateinit var urlInput: EditText
    private lateinit var tokenInput: EditText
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
        webView = findViewById(R.id.webView)

        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.addJavascriptInterface(NativeAndroidBridge(), "AndroidBridge")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return false
            }
        }

        findViewById<Button>(R.id.connectBtn).setOnClickListener {
            connectFromInputs()
        }
        findViewById<Button>(R.id.disconnectBtn).setOnClickListener {
            webLayout.visibility = View.GONE
            setupLayout.visibility = View.VISIBLE
        }

        val savedUrl = prefs.getString("server_url", "http://192.168.0.164:4790") ?: ""
        val savedToken = prefs.getString("pair_token", "") ?: ""
        urlInput.setText(savedUrl)
        tokenInput.setText(savedToken)

        if (savedUrl.isNotBlank() && savedToken.isNotBlank()) {
            loadPairedUi(savedUrl, savedToken)
        }
    }

    private fun connectFromInputs() {
        val rawInput = urlInput.text.toString().trim()
        var token = tokenInput.text.toString().trim()
        if (rawInput.isBlank()) {
            Toast.makeText(this, "Enter Desktop Pairing URL or Server URL", Toast.LENGTH_SHORT).show()
            return
        }

        val parsed = Uri.parse(rawInput)
        val urlToken = parsed.getQueryParameter("token")
        if (!urlToken.isNullOrBlank()) {
            token = urlToken
            tokenInput.setText(token)
        }
        val baseUrl = "${parsed.scheme ?: "http"}://${parsed.authority ?: rawInput}"
        if (token.isBlank()) {
            Toast.makeText(this, "Enter Pair Token from Desktop App", Toast.LENGTH_SHORT).show()
            return
        }

        prefs.edit()
            .putString("server_url", baseUrl)
            .putString("pair_token", token)
            .apply()

        loadPairedUi(baseUrl, token)
    }

    private fun loadPairedUi(baseUrl: String, token: String) {
        val target = "${baseUrl.trimEnd('/')}/mobile?token=${Uri.encode(token)}"
        setupLayout.visibility = View.GONE
        webLayout.visibility = View.VISIBLE
        webView.loadUrl(target)
    }
}
