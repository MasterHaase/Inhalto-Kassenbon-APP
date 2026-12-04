# Baut das Teilen-Ziel (Share Extension) in das Xcode-Projekt ein. Einmalig ausgeführt, Ergebnis ist eingecheckt.
# Aufruf (aus mobile/): ruby tool/teilen_ziel_einbauen.rb   (braucht: gem install xcodeproj)
require 'xcodeproj'

GRUPPE = 'group.de.inhalto.kassenbon'
proj = Xcodeproj::Project.open(File.join(__dir__, '..', 'ios', 'Runner.xcodeproj'))
runner = proj.targets.find { |t| t.name == 'Runner' }
abort 'Teilen-Ziel ist schon drin' if proj.targets.any? { |t| t.name == 'ShareExtension' }

ext = proj.new_target(:app_extension, 'ShareExtension', :ios, '15.0', nil, :swift)
grp = proj.main_group.new_group('ShareExtension', 'ShareExtension')
ext.add_file_references([grp.new_reference('ShareViewController.swift')])
grp.new_reference('Info.plist')
grp.new_reference('ShareExtension.entitlements')
xcc = grp.new_reference('ShareExtension.xcconfig')

ext.build_configurations.each do |c|
  c.base_configuration_reference = xcc
  s = c.build_settings
  s['PRODUCT_BUNDLE_IDENTIFIER'] = 'de.inhalto.kassenbon.ShareExtension'
  s['INFOPLIST_FILE'] = 'ShareExtension/Info.plist'
  s['CODE_SIGN_ENTITLEMENTS'] = 'ShareExtension/ShareExtension.entitlements'
  s['CODE_SIGN_STYLE'] = 'Automatic'
  s['CUSTOM_GROUP_ID'] = GRUPPE
  s['GENERATE_INFOPLIST_FILE'] = 'NO'
  s['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'
  s['PRODUCT_NAME'] = '$(TARGET_NAME)'
  s['SKIP_INSTALL'] = 'YES'
  s['SWIFT_VERSION'] = '5.0'
  s['TARGETED_DEVICE_FAMILY'] = '1,2'
  s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  s['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
end

runner.build_configurations.each do |c|
  c.build_settings['CODE_SIGN_ENTITLEMENTS'] = 'Runner/Runner.entitlements'
  c.build_settings['CUSTOM_GROUP_ID'] = GRUPPE
end
proj.main_group.find_subpath('Runner', false).new_reference('Runner.entitlements')

runner.add_dependency(ext)
embed = runner.new_copy_files_build_phase('Embed Foundation Extensions')
embed.symbol_dst_subfolder_spec = :plug_ins
bf = embed.add_file_reference(ext.product_reference, true)
bf.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
# vor „Thin Binary“, sonst meldet Xcode einen Zyklus
thin = runner.build_phases.find { |p| p.respond_to?(:name) && p.name == 'Thin Binary' }
if thin
  runner.build_phases.delete(embed)
  runner.build_phases.insert(runner.build_phases.index(thin), embed)
end
proj.save
puts 'Teilen-Ziel eingebaut'
