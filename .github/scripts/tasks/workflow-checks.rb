require 'yaml'

def workflow_source(file)
  root = File.realpath('.')
  unless File.file?(file) && File.realpath(file) == File.expand_path(file, root)
    abort("Workflow inputs must be regular files in the checkout: #{file}")
  end

  File.read(file)
end

def workflow_yaml(file)
  document = YAML.safe_load(workflow_source(file), aliases: true)
  abort("Expected a YAML mapping: #{file}") unless document.is_a?(Hash)
  document
end

workflow_files = Dir['.github/workflows/*.{yml,yaml}']
action_files = Dir['.github/actions/*/action.{yml,yaml}']
workflows = workflow_files.each_with_object({}) do |file, result|
  result[file] = workflow_yaml(file)
end

action_files.each { |file| workflow_yaml(file) }

pins = Hash.new { |found, action| found[action] = [] }
(workflow_files + action_files).each do |file|
  workflow_source(file).scan(/uses:\s+(actions\/[\w-]+)@([a-f0-9]{40})\b/).each do |action, revision|
    pins[action] << revision
  end
end
pins.each do |action, revisions|
  abort("#{action}: use one verified pin throughout the repository") if revisions.uniq.length > 1
end

def permissions(workflow, job)
  job.fetch('permissions', workflow.fetch('permissions', {}))
end

rank = { 'none' => 0, 'read' => 1, 'write' => 2 }
workflows.each do |file, workflow|
  workflow.fetch('jobs').each do |name, job|
    if job.fetch('env', {}).values.any? { |value| value.to_s.match?(/\$\{\{[^}]*\brunner\./) }
      abort("#{file} #{name}: runner context requires a step")
    end
    called = job['uses']&.delete_prefix('./')
    next unless called&.start_with?('.github/workflows/')

    granted = permissions(workflow, job)
    next if granted == 'write-all'

    target = workflows.fetch(called)
    target.fetch('jobs').each do |target_name, target_job|
      requested = permissions(target, target_job)
      abort("#{called} #{target_name}: declare scoped permissions") unless requested.is_a?(Hash)
      requested.each do |scope, access|
        allowed = granted == 'read-all' ? 'read' : granted.fetch(scope, 'none')
        if rank.fetch(access) > rank.fetch(allowed)
          abort("#{file} #{name}: #{called} #{target_name} requests #{scope}: #{access}, caller grants #{allowed}")
        end
      end
    end
  end
end
