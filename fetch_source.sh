#!/usr/bin/env bash
# shellcheck disable=SC2129
# Fetch Source Code from Private Repository
# 从私有仓库获取所有源代码和构建脚本

set +x # zhanlu_change - build credentials must never enter shell traces
set -e

# 保存当前目录
_CURRENT_DIR="$(pwd)"
_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# zhanlu_change start - the private source repository is configured per repository (Actions variable), never hard-coded here
SOURCE_REPO_URL="${SOURCE_REPO_URL:-}"
if [[ -z "${SOURCE_REPO_URL}" ]]; then
    echo "Error: SOURCE_REPO_URL is required (set the repository variable SOURCE_REPO_URL)" >&2
    exit 1
fi
# zhanlu_change end
SOURCE_BRANCH="${SOURCE_BRANCH:-develop}"
# zhanlu_change - platform fan-out may pin the exact zhanlu-code commit resolved during release preparation
REQUESTED_SOURCE_COMMIT="${SOURCE_COMMIT:-}"
SOURCE_DIR="${_SCRIPT_DIR}/.source-repo"
# zhanlu_change start - the build tree may live in a subdirectory of a source repository that also holds the kernel
SOURCE_SUBDIR="${SOURCE_SUBDIR:-}"
if [[ -n "${SOURCE_SUBDIR}" && ! "${SOURCE_SUBDIR}" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$ ]]; then
    echo "Error: SOURCE_SUBDIR must be a relative directory inside the source repository" >&2
    exit 1
fi

configure_source_sparse_checkout() {
    if [[ -n "${SOURCE_SUBDIR}" ]]; then
        git sparse-checkout set --cone "${SOURCE_SUBDIR}"
    elif [[ "$(git config --bool core.sparseCheckout || true)" == "true" ]]; then
        git sparse-checkout disable
    fi
}
# zhanlu_change end

# zhanlu_change start - customer deliveries never follow an unpinned branch from a direct workflow invocation
if [[ -n "${REQUESTED_SOURCE_COMMIT}" && ! "${REQUESTED_SOURCE_COMMIT}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Error: SOURCE_COMMIT must be an exact 40-character Git SHA" >&2
    exit 1
fi
if [[ "${ZHANLU_DELIVERY_PROFILE:-default}" != "default" ]]; then
    if [[ -z "${REQUESTED_SOURCE_COMMIT}" ]]; then
        echo "Error: non-default delivery profiles require a pinned SOURCE_COMMIT" >&2
        exit 1
    fi
    if [[ ! "${ZHANLU_DELIVERY_PROFILE_DIGEST:-}" =~ ^[0-9a-f]{64}$ ]]; then
        echo "Error: non-default delivery profiles require a SHA-256 ZHANLU_DELIVERY_PROFILE_DIGEST" >&2
        exit 1
    fi
    if [[ -z "${ASSETS_REPOSITORY:-}" ]]; then
        echo "Error: non-default delivery profiles require an allowlisted ASSETS_REPOSITORY" >&2
        exit 1
    fi
fi
# zhanlu_change end

# zhanlu_change start - keep credentials out of URLs, logs and Git configuration
source "${_SCRIPT_DIR}/scripts/secure-git.sh"
validate_source_url "${SOURCE_REPO_URL}"
# A freshly issued repository token can answer 404 for a few seconds, so retry before failing.
SOURCE_FETCH_RETRY_DELAY="${SOURCE_FETCH_RETRY_DELAY:-5}"
if [[ ! "${SOURCE_FETCH_RETRY_DELAY}" =~ ^[0-9]+$ ]]; then
    echo "Error: SOURCE_FETCH_RETRY_DELAY must be a whole number of seconds" >&2
    exit 1
fi
# Private source transport remains outside scripts/, which the fetched tree replaces.
fetch_source_once() {
    if [[ -n "${PRIVATE_SOURCE_REPOSITORY:-}" ]]; then
        if [[ "${SOURCE_REPO_URL}" != "https://github.com/${PRIVATE_SOURCE_REPOSITORY}.git" ]]; then
            echo "Error: private source URL does not match the configured repository" >&2
            return 1
        fi
        bash "${_SCRIPT_DIR}/.build-entry/private-git.sh" git fetch "$@"
    else
        secure_git fetch "$@"
    fi
}

fetch_source_ref() {
    local attempt=1
    until fetch_source_once "$@"; do
        if (( attempt >= 4 )); then
            return 1
        fi
        echo "Fetch attempt ${attempt} failed; retrying in $(( attempt * SOURCE_FETCH_RETRY_DELAY ))s..." >&2
        sleep "$(( attempt * SOURCE_FETCH_RETRY_DELAY ))"
        attempt=$(( attempt + 1 ))
    done
}
echo "=== Source Code Fetching Script ==="
# zhanlu_change end
echo "SOURCE_BRANCH: ${SOURCE_BRANCH}"
echo "SOURCE_COMMIT: ${REQUESTED_SOURCE_COMMIT:-<resolve from branch>}" # zhanlu_change
echo "SOURCE_DIR: ${SOURCE_DIR}"
echo "SOURCE_SUBDIR: ${SOURCE_SUBDIR:-<repository root>}" # zhanlu_change

# git workaround for CI environments
if [[ "${CI_BUILD}" != "no" ]] || [[ -n "${GITHUB_ACTIONS}" ]]; then
  git config --global --add safe.directory "${SOURCE_DIR}"
  # 在 CI 环境中禁用交互式提示
  export GIT_TERMINAL_PROMPT=0
fi

# 清理旧目录（如果需要强制克隆）
if [[ "${SOURCE_FORCE_CLONE}" == "yes" ]] && [[ -d "${SOURCE_DIR}" ]]; then
    echo "Force clone enabled, removing existing directory..."
    rm -rf "${SOURCE_DIR}"
fi

# 克隆或更新仓库
if [[ -d "${SOURCE_DIR}/.git" ]]; then
    echo "Source repository already exists, updating..."
    cd "${SOURCE_DIR}"
    git config core.autocrlf false # zhanlu_change - preserve release-pinned Profile bytes on Windows
    
    # zhanlu_change - overwrite legacy credential-bearing remotes even without a token
    git remote set-url origin "${SOURCE_REPO_URL}"
    configure_source_sparse_checkout # zhanlu_change

    # zhanlu_change start - prefer the pinned commit; retain branch-only compatibility
    SOURCE_FETCH_REF="${REQUESTED_SOURCE_COMMIT:-${SOURCE_BRANCH}}"
    fetch_source_ref origin "${SOURCE_FETCH_REF}" || {
        echo "Error: Failed to fetch from origin. Check your token permissions."
        exit 1
    }
    if [[ -n "${REQUESTED_SOURCE_COMMIT}" ]]; then
        git checkout --detach FETCH_HEAD
    else
        git checkout "${SOURCE_BRANCH}" 2>/dev/null || git checkout -b "${SOURCE_BRANCH}" "origin/${SOURCE_BRANCH}"
        git reset --hard "origin/${SOURCE_BRANCH}"
    fi
    # zhanlu_change end
    
    SOURCE_COMMIT=$(git rev-parse HEAD)
    echo "Updated to commit: ${SOURCE_COMMIT}"
else
    echo "Cloning source repository..."
    mkdir -p "${SOURCE_DIR}"
    cd "${SOURCE_DIR}"
    
    git init -q
    git config core.autocrlf false # zhanlu_change - preserve release-pinned Profile bytes on Windows
    git remote add origin "${SOURCE_REPO_URL}"
    configure_source_sparse_checkout # zhanlu_change
    
    # 获取指定分支
    # zhanlu_change start - fetch a release-pinned commit when supplied
    SOURCE_FETCH_REF="${REQUESTED_SOURCE_COMMIT:-${SOURCE_BRANCH}}"
    echo "Fetching source ref: ${SOURCE_FETCH_REF}"
    fetch_source_ref --depth 1 origin "${SOURCE_FETCH_REF}" || {
        echo "Error: Failed to clone repository. Check your token permissions."
        exit 1
    }
    git checkout FETCH_HEAD
    # zhanlu_change end
    
    SOURCE_COMMIT=$(git rev-parse HEAD)
    echo "Cloned at commit: ${SOURCE_COMMIT}"
fi

# zhanlu_change start - never continue when a remote returned a different commit than the release pin
if [[ -n "${REQUESTED_SOURCE_COMMIT}" && "${SOURCE_COMMIT}" != "${REQUESTED_SOURCE_COMMIT}" ]]; then
    echo "Error: fetched source commit ${SOURCE_COMMIT}, expected ${REQUESTED_SOURCE_COMMIT}"
    exit 1
fi
# zhanlu_change end

# zhanlu_change start - a subdirectory layout builds the kernel from the same fetched commit
SOURCE_ROOT="${SOURCE_DIR}${SOURCE_SUBDIR:+/${SOURCE_SUBDIR}}"
if [[ ! -d "${SOURCE_ROOT}" ]]; then
    echo "Error: ${SOURCE_SUBDIR} not found at source commit ${SOURCE_COMMIT}" >&2
    exit 1
fi
if [[ -n "${SOURCE_SUBDIR}" ]]; then
    # A separately requested kernel ref is accepted only while it names the same source.
    if [[ -n "${ZHANLU_CORE_REF:-}" && "${ZHANLU_CORE_REF}" != "${SOURCE_BRANCH}" && "${ZHANLU_CORE_REF}" != "${SOURCE_COMMIT}" ]]; then
        echo "Error: kernel ref ${ZHANLU_CORE_REF} differs from source ${SOURCE_BRANCH}@${SOURCE_COMMIT}; this layout builds both from one commit" >&2
        exit 1
    fi
    ZHANLU_CORE_GIT_DIR="${SOURCE_DIR}"
    ZHANLU_CORE_REF="${SOURCE_COMMIT}"
    export ZHANLU_CORE_GIT_DIR ZHANLU_CORE_REF
fi
# zhanlu_change end

# 返回到工作目录
cd "${_SCRIPT_DIR}"

# 复制所有源代码文件到当前目录
echo ""
echo "=== Copying source files ==="

# 需要复制的目录列表
DIRS_TO_COPY=(
    "build"
    "dev"
    "delivery-profiles" # zhanlu_change - customer delivery profiles are source-owned build inputs
    "icons"
    "patches"
    "scripts"
    "src"
    "stores"
    "upstream"
)

# 复制目录
for dir in "${DIRS_TO_COPY[@]}"; do
    if [[ -d "${SOURCE_ROOT}/${dir}" ]]; then # zhanlu_change
        echo "Copying ${dir}/..."
        rm -rf "${_SCRIPT_DIR}/${dir}"
        cp -r "${SOURCE_ROOT}/${dir}" "${_SCRIPT_DIR}/" # zhanlu_change
    else
        echo "Warning: ${dir}/ not found in source repository"
    fi
done

# 需要复制的文件列表
FILES_TO_COPY=(
    "build.sh"
    "build_cli.sh"
    "check_cron_or_pr.sh"
    "check_tags.sh"
    "create-release.sh"
    "get_pr.sh"
    "get_repo.sh"
    "build_zhanlu_agent_resources.sh"
    "get_zhanlu.sh" # zhanlu_change - sourced by older private revisions; skipped with a warning once retired
    "get_zhanlu_remote_exts.sh"
    "write_zhanlu_root_env.sh"
    "prepare_assets.sh"
    "prepare_checksums.sh"
    "prepare_src.sh"
    "prepare_zhanlu_cli_assets.sh" # zhanlu_change - copy standalone CLI compatibility asset builder
    "prepare_vscode.sh"
    "prepare_zhanlu.sh"
    "prepare_zhanlu_remote_exts.sh"
    "product.json"
    "release.sh"
    "release_notes.md"
    "test_zhanlu_integration.sh"
    "test_zhanlu_remote_exts_integration.sh"
    "undo_telemetry.sh"
    "update_upstream.sh"
    "update_version.sh"
    "upload_sourcemaps.sh"
    "utils.sh"
    "version.sh"
    "announcements-builtin.json"
    "announcements-extra.json"
    "npmrc"
    ".git-msg"
    # zhanlu_change start - setup-node runs after this script, so Node must come from zhanlu-code
    ".nvmrc"
    # zhanlu_change end
    "FUNDING.json"
)

# 复制文件
echo ""
echo "Copying individual files..."
for file in "${FILES_TO_COPY[@]}"; do
    if [[ -f "${SOURCE_ROOT}/${file}" ]]; then # zhanlu_change
        echo "Copying ${file}..."
        cp "${SOURCE_ROOT}/${file}" "${_SCRIPT_DIR}/" # zhanlu_change
    else
        echo "Warning: ${file} not found in source repository"
    fi
done

# 设置脚本可执行权限
echo ""
echo "Setting executable permissions..."
find "${_SCRIPT_DIR}" -type f -name "*.sh" -exec chmod +x {} \;

# zhanlu_change start - validate profile digest and allowlisted release target against the exact fetched commit
if [[ "${ZHANLU_DELIVERY_PROFILE:-default}" == "default" && -n "${GITHUB_ACTIONS:-}" && "${ASSETS_REPOSITORY:-${GITHUB_REPOSITORY:-}}" != "${GITHUB_REPOSITORY:-}" ]]; then
    echo "Error: default delivery may publish only to the workflow repository" >&2
    exit 1
elif [[ "${ZHANLU_DELIVERY_PROFILE:-default}" != "default" ]]; then
    EXPECTED_ASSETS_REPOSITORY="${ASSETS_REPOSITORY:-}"
    # shellcheck disable=SC1091
    source "${_SCRIPT_DIR}/scripts/prepare_delivery_profile.sh"
    prepare_delivery_profile "${_SCRIPT_DIR}"
    if [[ -z "${EXPECTED_ASSETS_REPOSITORY}" || "${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" != "${EXPECTED_ASSETS_REPOSITORY}" ]]; then
        echo "Error: delivery assets repository ${EXPECTED_ASSETS_REPOSITORY:-<missing>} does not match allowlisted profile target ${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" >&2
        cleanup_delivery_profile
        exit 1
    fi
    cleanup_delivery_profile
    unset ZHANLU_DELIVERY_PLUGINS_DIR ZHANLU_DELIVERY_STAGING_DIR
fi
# zhanlu_change end

# 显示摘要
echo ""
echo "=== Source Code Fetch Summary ==="
echo "SOURCE_COMMIT=\"${SOURCE_COMMIT}\""
echo "SOURCE_BRANCH=\"${SOURCE_BRANCH}\""
echo "ZHANLU_DELIVERY_PROFILE=\"${ZHANLU_DELIVERY_PROFILE:-default}\"" # zhanlu_change
echo "ZHANLU_DELIVERY_PROFILE_DIGEST=\"${ZHANLU_DELIVERY_PROFILE_DIGEST:-}\"" # zhanlu_change
echo "All source files copied successfully!"

# 导出环境变量（供后续脚本使用）
export SOURCE_COMMIT
export SOURCE_BRANCH
# zhanlu_change start - expose the pinned delivery inputs to every downstream packaging script
export ZHANLU_DELIVERY_PROFILE="${ZHANLU_DELIVERY_PROFILE:-default}"
export ZHANLU_DELIVERY_SOURCE_COMMIT="${SOURCE_COMMIT}"
export ZHANLU_DELIVERY_PROFILE_DIGEST="${ZHANLU_DELIVERY_PROFILE_DIGEST:-}"
# zhanlu_change end

# for GH actions / CI environments
if [[ -n "${ZL_BRAND_REQUEST:-}" || -n "${ZL_BRAND_ASSET_PREFIX:-}" ]]; then
    # Older source revisions must not silently ship the default desktop brand.
    node scripts/desktop-brand.mjs prefix >/dev/null
    if [[ -n "${GITHUB_ENV:-}" ]]; then
        node -e 'const raw = process.env.ZL_BRAND_REQUEST || ""; const brand = raw === "Zhanlu" ? "" : raw; const prefix = process.env.ZL_BRAND_ASSET_PREFIX || ""; if (brand) { const key = prefix ? brand + "\0" + prefix : brand; console.log("ZL_BRAND_SUFFIX=-" + require("crypto").createHash("sha256").update(key).digest("hex")); }' >> "${GITHUB_ENV}"
    fi
fi
if [[ "${GITHUB_ENV}" ]]; then
    echo "SOURCE_COMMIT=${SOURCE_COMMIT}" >> "${GITHUB_ENV}"
    echo "SOURCE_BRANCH=${SOURCE_BRANCH}" >> "${GITHUB_ENV}"
    echo "ZHANLU_DELIVERY_PROFILE=${ZHANLU_DELIVERY_PROFILE}" >> "${GITHUB_ENV}" # zhanlu_change
    echo "ZHANLU_DELIVERY_SOURCE_COMMIT=${SOURCE_COMMIT}" >> "${GITHUB_ENV}" # zhanlu_change
    echo "ZHANLU_DELIVERY_PROFILE_DIGEST=${ZHANLU_DELIVERY_PROFILE_DIGEST}" >> "${GITHUB_ENV}" # zhanlu_change
    # zhanlu_change start - later kernel preparation archives this checkout instead of cloning again
    if [[ -n "${SOURCE_SUBDIR}" ]]; then
        echo "ZHANLU_CORE_GIT_DIR=${ZHANLU_CORE_GIT_DIR}" >> "${GITHUB_ENV}"
        echo "ZHANLU_CORE_REF=${ZHANLU_CORE_REF}" >> "${GITHUB_ENV}"
    fi
    # zhanlu_change end
fi

echo ""
echo "=== Source Code Fetching Complete ==="
