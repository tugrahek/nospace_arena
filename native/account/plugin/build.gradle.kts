plugins { id("com.android.library"); id("org.jetbrains.kotlin.android") }

android {
    namespace = "com.tugrahek.nospace.auth"
    compileSdk = 36
    buildToolsVersion = "36.1.0"
    defaultConfig { minSdk = 24; targetSdk = 36; consumerProguardFiles("consumer-rules.pro") }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].res.srcDir("../private-res")
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    compileOnly("org.godotengine:godot:4.6.3.stable")
    implementation("com.google.firebase:firebase-auth:24.0.1")
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    testImplementation("junit:junit:4.13.2")
}

tasks.register<Copy>("stageAars") {
    dependsOn("assembleDebug", "assembleRelease")
    from(layout.buildDirectory.file("outputs/aar/plugin-debug.aar")) { into("debug"); rename { "NoSpaceAccount-debug.aar" } }
    from(layout.buildDirectory.file("outputs/aar/plugin-release.aar")) { into("release"); rename { "NoSpaceAccount-release.aar" } }
    into(rootProject.layout.projectDirectory.dir("../../addons/NoSpaceAccount/bin"))
}
