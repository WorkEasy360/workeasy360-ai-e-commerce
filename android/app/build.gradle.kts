// WorkEasy Commerce merchant admin as an Android app: a Trusted Web Activity
// that opens the live admin in Chrome (so WorkEasy360 sign-in works as on the web).
plugins {
    id("com.android.application")
}

// The admin's address. Change it here only.
val adminHost = "commerce-admin.workeasy360.com"

// Release signing comes from the CI secrets (see .github/workflows/android.yml).
// Without them the APK is signed with a throwaway debug key: it installs, but
// an update needs the old app uninstalled first, and Chrome shows a small address bar.
val keystorePath: String? = System.getenv("ANDROID_KEYSTORE_PATH")

android {
    namespace = "com.workeasy360.commerce.admin"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.workeasy360.commerce.admin"
        minSdk = 26
        targetSdk = 35
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = "1.0.${System.getenv("GITHUB_RUN_NUMBER") ?: "0"}"
        manifestPlaceholders["adminHost"] = adminHost
        resValue("string", "launch_url", "https://$adminHost/")
        resValue(
            "string",
            "asset_statements",
            "[{ \\\"relation\\\": [\\\"delegate_permission/common.handle_all_urls\\\"], " +
                "\\\"target\\\": { \\\"namespace\\\": \\\"web\\\", \\\"site\\\": \\\"https://$adminHost\\\" } }]",
        )
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.5.0")
}
