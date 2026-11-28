@tool
extends EditorPlugin

var _exporter: EditorExportPlugin


func _enter_tree() -> void:
	_exporter = AccountExporter.new()
	add_export_plugin(_exporter)


func _exit_tree() -> void:
	remove_export_plugin(_exporter)
	_exporter = null


class AccountExporter extends EditorExportPlugin:
	func _get_name() -> String:
		return "NoSpaceAccount"


	func _supports_platform(platform: EditorExportPlatform) -> bool:
		return platform is EditorExportPlatformAndroid


	func _get_android_libraries(_platform: EditorExportPlatform, debug: bool) -> PackedStringArray:
		var variant: String = "debug" if debug else "release"
		return PackedStringArray(["NoSpaceAccount/bin/%s/NoSpaceAccount-%s.aar" % [variant, variant]])


	func _get_android_dependencies(_platform: EditorExportPlatform, _debug: bool) -> PackedStringArray:
		# A regular AAR does not embed Maven dependencies. Keep aligned with the native build.
		return PackedStringArray(["com.google.firebase:firebase-auth:24.0.1",
			"androidx.credentials:credentials:1.6.0", "androidx.credentials:credentials-play-services-auth:1.6.0",
			"com.google.android.libraries.identity.googleid:googleid:1.1.1"])
